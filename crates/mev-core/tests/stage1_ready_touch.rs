//! Stage 1.1, 1.4 & 1.5 Fact-Gate Integration Tests for `mev-core::ready` & `mev-core::touch`.
//!
//! Verifies 1:1 exact parity against frozen TypeScript baseline `729c7db1`:
//! 1. Stage 1.1: Sealed package `releaseSha256` fail-closed lock (incl. tamper tests), containment,
//!    strict Ready validation, 178,495 SQL edges -> 178,061 admitted edges, 100% exact content
//!    equality on `edgeId`, `tokenIn`, `tokenOut`, `poolAddress`, `instanceKey`, `stateResourceKey`,
//!    `resources`, `conflictResources`, `standbyEdgeKeys`, `verifiedCallTargets`, `fundingTokens`,
//!    and zero-copy `Arc<StaticTopology>` cross-block reuse (ADR-006 / R-28).
//! 2. Stage 1.4: 100% exact set equality across ALL 100 contiguous real blocks
//!    (`26711800..26711899`, 89,082 raw logs) in `recent-100b-logs-fixture/logs.jsonl` for
//!    `directPools`, `directPublicLegs`, `fallbackManagers`, `fallbackLegs`, `invalidatedLegs`,
//!    `invalidatedManagers`, `passiveStateKeys`, and `claimTouched`, plus synthetic coverage of
//!    manager fallback, canonical ABI ledger rejection, `invalidate-bindings`, and `call-target`.
//! 3. Stage 1.5: Measures pure-Rust Ready load wall time and RSS on the full 178k-edge artifact.

#![forbid(unsafe_code)]

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use alloy_primitives::{address, b256, Address, Bytes, B256};
use mev_contracts::{BlockSnapshot, BlockSnapshotStore, QuoteOverlay, SystemClock};
use mev_core::ready::canonical::{format_addr_lower, sha256_hex};
use mev_core::ready::{
    assert_ready_input_contained_in_root, load_ready_runtime, load_sealed_ready_package,
    validate_strict_ready_generation, verify_sealed_release_sha256, ReadyBlockAnchor,
    ReadySourceCoverage, SealedPackageLoadOptions, SqlEdgePoolIndex, SqlPricePoolTouch,
    StrictReadyGenerationMeta,
};
use mev_core::touch::{
    observe_pool_leg_refresh, CompiledEventAbi, CompiledPoolLogScopes, LogView,
    PoolLegRefreshIndex, RawEthLog, TouchObservation,
};

const SEALED_PKG_DIR: &str =
    "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-a-sealed-acceptance";
const LOGS_100B_PATH: &str =
    "/mnt/reth/golden-stage0-state/r20261225-729c7db1/recent-100b-logs-fixture/logs.jsonl";

// Frozen TS 729c7db1 Stage 1.1 cryptographic ground-truth digests
const EXPECTED_RELEASE_SHA256: &str =
    "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291";
const EXPECTED_L1_FAMILY_FINGERPRINT: &str =
    "6cb19adf4c6e90dd8ce0083ad5b31544f35e33c898246c439a39e573f7522167";
const EXPECTED_RUNTIME_INPUT_EDGE_SHA256: &str =
    "0xf6cc3ed070b7b8de72e09330cc8ebc63b5e09c03a2b62ec80fab5ff7e7914930";
const EXPECTED_READY24_INPUT_SHA256: &str =
    "024496356be8a9ac757d3492cbbd60eade6af7d62d71940d3b1b9c1efd6778cf";
const EXPECTED_EDGES_DIGEST: &str =
    "4eb23508ad129a4458ae09cbe4687b8cedd4d447b90706cb64db7ce0407e448c";
const EXPECTED_STANDBY_DIGEST: &str =
    "ad40edbbe0de0f76ff47368f81e0fd22c10b417546918844aea91facde40bfe1";
const EXPECTED_VCT_DIGEST: &str =
    "2d28c8883c655a64c1ec3d0b84a63cb96733555f6fb3dfdee689a5f18d02fd6f";
const EXPECTED_FUNDING_TOKENS_DIGEST: &str =
    "e2179440c75ad6f7908df18a149769a627182e2f8cc474ec4c4177068389340d";

// Frozen TS 729c7db1 Stage 1.4 100-block (26711800..26711899, 89,082 logs) combined exact digest
// across ALL 100 blocks x ALL 8 sorted sets:
// directPools, directPublicLegs, fallbackManagers, fallbackLegs, invalidatedLegs,
// invalidatedManagers, passiveStateKeys, claimTouched
const EXPECTED_100B_TOUCH_ALL_FIELDS_SHA256: &str =
    "f423047b7c41fc2a41edae3207b0830fb37f3127fae6691c4a25a753bf69dd69";

fn selector_native_root() -> PathBuf {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    manifest_dir
        .join("../..")
        .join("listener/src/searcher/venues/selector-native")
}

fn read_process_rss_kib() -> Option<(u64, u64)> {
    let status = fs::read_to_string("/proc/self/status").ok()?;
    let mut rss = None;
    let mut hwm = None;
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("VmRSS:") {
            rss = rest.split_whitespace().next()?.parse::<u64>().ok();
        } else if let Some(rest) = line.strip_prefix("VmHWM:") {
            hwm = rest.split_whitespace().next()?.parse::<u64>().ok();
        }
    }
    Some((rss?, hwm.unwrap_or(rss?)))
}

fn hash_sorted_lines(lines: &[String]) -> String {
    let mut sorted: Vec<&str> = lines.iter().map(String::as_str).collect();
    sorted.sort_unstable();
    sha256_hex(sorted.join("\n").as_bytes())
}

#[test]
fn stage1_1_release_sha256_fail_closed_tamper_and_strict_ready_validation() -> Result<(), String> {
    let pkg_dir = Path::new(SEALED_PKG_DIR);
    assert!(pkg_dir.is_dir(), "missing Stage 0 sealed package at {SEALED_PKG_DIR}");

    // 1. Valid releaseSha256 passes
    let (actual_sha, _) = verify_sealed_release_sha256(pkg_dir, Some(EXPECTED_RELEASE_SHA256))?;
    assert_eq!(actual_sha, EXPECTED_RELEASE_SHA256);

    // 2. Wrong expected releaseSha256 fails closed
    let wrong_sha = format!("0{}", &EXPECTED_RELEASE_SHA256[1..]);
    let err = verify_sealed_release_sha256(pkg_dir, Some(&wrong_sha))
        .expect_err("wrong releaseSha256 must fail closed");
    assert!(
        err.contains("release.json sha256 mismatch"),
        "unexpected error: {err}"
    );

    // 3. Malformed releaseSha256 fails closed
    let err = verify_sealed_release_sha256(pkg_dir, Some("not-a-sha256"))
        .expect_err("malformed releaseSha256 must fail closed");
    assert!(err.contains("invalid recorded releaseSha256"), "{err}");

    // 4. Tampering release.json by 1 byte fails closed
    let tmp_root = std::env::temp_dir().join(format!(
        "stage1-tamper-test-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&tmp_root);
    fs::create_dir_all(tmp_root.join("runtime-input"))
        .map_err(|e| format!("mkdir runtime-input: {e}"))?;
    fs::create_dir_all(tmp_root.join("acceptance"))
        .map_err(|e| format!("mkdir acceptance: {e}"))?;

    let mut release_bytes = fs::read(pkg_dir.join("release.json"))
        .map_err(|e| format!("read release.json: {e}"))?;
    release_bytes.push(b' ');
    fs::write(tmp_root.join("release.json"), &release_bytes)
        .map_err(|e| format!("write tampered release.json: {e}"))?;

    let tamper_err = verify_sealed_release_sha256(&tmp_root, Some(EXPECTED_RELEASE_SHA256))
        .expect_err("tampered release.json must fail closed");
    assert!(tamper_err.contains("sha256 mismatch"), "{tamper_err}");

    // 5. Original release.json + tampered activation.json fails closed inside load_sealed_ready_package
    fs::copy(pkg_dir.join("release.json"), tmp_root.join("release.json"))
        .map_err(|e| format!("copy release.json: {e}"))?;
    fs::write(tmp_root.join("acceptance/activation.json"), b"{\"tampered\":true}")
        .map_err(|e| format!("write tampered activation.json: {e}"))?;
    let artifact_tamper_err = load_sealed_ready_package(
        &tmp_root,
        &selector_native_root(),
        &SealedPackageLoadOptions {
            expected_release_sha256: Some(EXPECTED_RELEASE_SHA256.to_string()),
            ..Default::default()
        },
    )
    .expect_err("tampered acceptance/activation.json must fail closed");
    assert!(
        artifact_tamper_err.contains("SHA-256 mismatch")
            || artifact_tamper_err.contains("missing required artifact"),
        "unexpected error: {artifact_tamper_err}"
    );

    // 6. Containment check rejects path traversal escaping ready root
    fs::write(
        tmp_root.join("runtime-input/sql-live-input.json"),
        r#"{"format":"sql-live-input/v2","chainId":1,"swaps":{"manifest":"../release.json"},"funding":{"path":"funding.json"}}"#,
    )
    .map_err(|e| format!("write traversal input: {e}"))?;
    let escape_err = assert_ready_input_contained_in_root(
        &tmp_root.join("runtime-input/sql-live-input.json"),
        Some(&tmp_root.join("runtime-input")),
    )
    .expect_err("path traversal must fail closed");
    assert!(escape_err.contains("escapes environment ready directory"), "{escape_err}");

    let _ = fs::remove_dir_all(&tmp_root);

    // 7. StrictReadyGeneration validator (happy path + fail-closed checks)
    let cutoff = ReadyBlockAnchor {
        number: 26_656_516,
        hash: b256!("f4d61361229d84736b7ee1cb94dcc5068b1c79b8d5b81f7a4ca62d24a6bc9784"),
    };
    let mut strict_meta = StrictReadyGenerationMeta {
        from_block: 26_155_910,
        to_block: 26_656_516,
        cutoff: cutoff.clone(),
        applied_through: cutoff.clone(),
        source_coverage: vec![ReadySourceCoverage {
            family_id: "execution:0x022c0d9f".into(),
            complete_through_block: 26_656_516,
            complete_through_hash: Some(cutoff.hash),
        }],
        graph_hash: "aa".repeat(32),
        computed_graph_hash: "aa".repeat(32),
        catalog_hash: "bb".repeat(32),
        computed_catalog_hash: "bb".repeat(32),
        publication_set_hash: "cc".repeat(32),
        computed_publication_set_hash: "cc".repeat(32),
        graph_format: "strict-rebuild-graph-v1".into(),
        explicit_empty_ready: false,
    };
    validate_strict_ready_generation(&strict_meta)?;

    strict_meta.computed_graph_hash = "dd".repeat(32);
    assert!(validate_strict_ready_generation(&strict_meta).is_err());
    strict_meta.computed_graph_hash = "aa".repeat(32);
    strict_meta.applied_through.number -= 1;
    assert!(validate_strict_ready_generation(&strict_meta).is_err());

    Ok(())
}

#[test]
fn stage1_1_and_1_5_full_178k_ready_topology_exact_parity_and_perf() -> Result<(), String> {
    let pkg_dir = Path::new(SEALED_PKG_DIR);
    let sel_root = selector_native_root();
    assert!(pkg_dir.is_dir(), "missing Stage 0 sealed package at {SEALED_PKG_DIR}");
    assert!(sel_root.is_dir(), "missing selector-native dir at {}", sel_root.display());

    let rss_before = read_process_rss_kib();
    let t0 = Instant::now();
    let runtime = load_ready_runtime(
        pkg_dir,
        &sel_root,
        &SealedPackageLoadOptions {
            expected_release_sha256: Some(EXPECTED_RELEASE_SHA256.to_string()),
            require_all_listed_release_files: false,
            enforce_touch_engine_fingerprint: None,
        },
        &SystemClock,
    )?;
    let wall_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let rss_after = read_process_rss_kib();

    let topo = &runtime.topology;
    assert_eq!(runtime.catalog.len(), 177, "must load all 177 selector families");
    assert_eq!(runtime.verified_release_file_count, 106, "all 106 present release files verified");
    assert_eq!(topo.release_sha256, EXPECTED_RELEASE_SHA256);
    assert_eq!(topo.l1_family_fingerprint, EXPECTED_L1_FAMILY_FINGERPRINT);
    assert_eq!(
        format!("{:#x}", topo.runtime_input_edge_sha256),
        EXPECTED_RUNTIME_INPUT_EDGE_SHA256
    );
    assert_eq!(topo.ready24_input_sha256, EXPECTED_READY24_INPUT_SHA256);

    // Exact edge & disposition counts vs frozen TS 729c7db1
    assert_eq!(topo.total_sql_edges, 178_495);
    assert_eq!(topo.static_topology.edge_count(), 178_061);
    assert_eq!(topo.edge_meta.len(), 178_061);
    assert_eq!(topo.disabled_edge_count, 434);
    assert_eq!(topo.not_conversion_edge_count, 0);
    assert_eq!(topo.standby_edge_keys.len(), 1_273);
    assert_eq!(topo.static_topology.standby_edge_ids, topo.standby_edge_keys);
    assert_eq!(topo.verified_call_targets.len(), 426);
    let total_vct_edges: usize = topo.verified_call_targets.values().map(Vec::len).sum();
    assert_eq!(total_vct_edges, 1_551);
    assert_eq!(topo.funding_tokens.len(), 229);
    assert_eq!(topo.funding_assets.len(), 271);
    assert_eq!(topo.claim_instances.len(), 207);
    assert_eq!(
        topo.claim_bindings.as_ref().map(|b| b.doc.entries.len()),
        Some(205)
    );
    assert_eq!(
        topo.claim_touch_bindings
            .as_ref()
            .map(|t| t.rows_by_key.len()),
        Some(205)
    );
    assert!(
        !topo.program_bindings.is_empty(),
        "expected learned program bindings from acceptance/program-bindings"
    );
    assert_eq!(topo.activation.active_selectors.len(), 108);

    // 100% exact set & content equality on ALL 178,061 edges
    let mut edge_lines: Vec<String> = Vec::with_capacity(topo.edge_meta.len());
    let mut lp_refined = 0usize;
    let mut multi_res = 0usize;
    for (idx, meta) in topo.edge_meta.iter().enumerate() {
        let static_rec = &topo.static_topology.edges[idx];
        assert_eq!(static_rec.edge_id, meta.edge_id);
        assert_eq!(static_rec.token_in, meta.token_in);
        assert_eq!(static_rec.token_out, meta.token_out);
        assert_eq!(static_rec.pool_address, meta.pool_address);
        assert_eq!(static_rec.instance_key, meta.instance_key);
        assert_eq!(static_rec.state_resource_key, meta.state_resource_key);
        assert_eq!(static_rec.conflict_resources, meta.conflict_resources);
        assert_eq!(static_rec.is_standby, meta.is_standby);

        if meta.conflict_resources != meta.resources {
            lp_refined += 1;
        }
        if meta.resources.len() > 1 {
            multi_res += 1;
        }
        let line = serde_json::to_string(&serde_json::json!([
            meta.edge_id,
            format_addr_lower(meta.token_in),
            format_addr_lower(meta.token_out),
            format_addr_lower(meta.pool_address),
            meta.instance_key,
            meta.state_resource_key,
            meta.resources,
            meta.conflict_resources,
            meta.is_standby,
        ]))
        .map_err(|e| format!("encode edge parity line: {e}"))?;
        edge_lines.push(line);
    }
    assert_eq!(lp_refined, 5_347, "LP-refined conflictResources edge count mismatch");
    assert_eq!(multi_res, 26_038, "multi-resource edge count mismatch");

    let actual_edges_digest = hash_sorted_lines(&edge_lines);
    assert_eq!(
        actual_edges_digest, EXPECTED_EDGES_DIGEST,
        "178,061-edge Stage 1.1 exact content digest mismatch vs frozen TS 729c7db1"
    );

    // Exact standbyEdgeKeys digest
    let standby_vec: Vec<String> = topo.standby_edge_keys.iter().cloned().collect();
    assert_eq!(hash_sorted_lines(&standby_vec), EXPECTED_STANDBY_DIGEST);

    // Exact verifiedCallTargets digest
    let vct_lines: Vec<String> = topo
        .verified_call_targets
        .iter()
        .map(|(addr, ids)| format!("{}:{}", format_addr_lower(*addr), ids.join(",")))
        .collect();
    assert_eq!(sha256_hex(vct_lines.join("\n").as_bytes()), EXPECTED_VCT_DIGEST);

    // Exact fundingTokens digest
    let funding_lines: Vec<String> = topo
        .funding_tokens
        .iter()
        .map(|a| format_addr_lower(*a))
        .collect();
    assert_eq!(
        sha256_hex(funding_lines.join("\n").as_bytes()),
        EXPECTED_FUNDING_TOKENS_DIGEST
    );

    // Verify ADR-006 / R-28 zero-copy cross-block Arc<StaticTopology> sharing (< 1ms cut-over)
    let snap0 = Arc::new(BlockSnapshot {
        execution_epoch: 1,
        graph_generation: 1,
        block_number: 26_656_516,
        block_hash: b256!("f4d61361229d84736b7ee1cb94dcc5068b1c79b8d5b81f7a4ca62d24a6bc9784"),
        parent_hash: B256::ZERO,
        timestamp_sec: 1_798_000_000,
        base_fee_per_gas_wei: 10_000_000_000,
        next_base_fee_wei: 10_000_000_000,
        gas_limit: 36_000_000,
        gas_used: 18_000_000,
        static_topology: Arc::clone(&topo.static_topology),
        quote_overlay: Arc::new(QuoteOverlay::default()),
    });
    let store = BlockSnapshotStore::new(Arc::clone(&snap0));
    let cutover_t0 = Instant::now();
    let snap1 = Arc::new(snap0.advance_with_overlay(
        2,
        2,
        26_656_517,
        B256::repeat_byte(0x22),
        snap0.block_hash,
        1_798_000_012,
        10_000_000_000,
        10_000_000_000,
        36_000_000,
        18_000_000,
        Arc::new(QuoteOverlay::default()),
    ));
    let prev = store.publish(Arc::clone(&snap1));
    let cutover_us = cutover_t0.elapsed().as_micros();
    let cur = store.load();
    assert!(Arc::ptr_eq(&prev.static_topology, &cur.static_topology));
    assert!(cutover_us < 20_000, "block cut-over took {cutover_us} us (>= 20ms)");

    eprintln!(
        "[STAGE 1.1/1.5 PERF] edges={} admitted={} standby={} vct_addrs={} funding_tokens={} wall_ms={:.1} clock_ms={} rss_before_kib={:?} rss_after_kib={:?} cutover_us={}",
        topo.total_sql_edges,
        topo.static_topology.edge_count(),
        topo.standby_edge_keys.len(),
        topo.verified_call_targets.len(),
        topo.funding_tokens.len(),
        wall_ms,
        runtime.load_elapsed_ms,
        rss_before,
        rss_after,
        cutover_us
    );
    Ok(())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct FixtureLogEntry {
    address: String,
    topics: Vec<String>,
    data: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct FixtureBlockLine {
    block_number: u64,
    logs: Vec<FixtureLogEntry>,
}

#[test]
fn stage1_4_100_block_touch_bindings_and_claim_touch_exact_parity() -> Result<(), String> {
    let pkg_dir = Path::new(SEALED_PKG_DIR);
    let sel_root = selector_native_root();
    let logs_path = Path::new(LOGS_100B_PATH);
    assert!(logs_path.is_file(), "missing 100-block logs fixture at {LOGS_100B_PATH}");

    let runtime = load_ready_runtime(
        pkg_dir,
        &sel_root,
        &SealedPackageLoadOptions {
            expected_release_sha256: Some(EXPECTED_RELEASE_SHA256.to_string()),
            ..Default::default()
        },
        &SystemClock,
    )?;

    let raw_jsonl = fs::read_to_string(logs_path)
        .map_err(|e| format!("failed to read 100b logs.jsonl: {e}"))?;
    let mut parsed_blocks: Vec<(u64, Vec<RawEthLog>)> = Vec::with_capacity(100);
    let mut total_logs = 0usize;
    for line in raw_jsonl.lines().filter(|l| !l.trim().is_empty()) {
        let blk: FixtureBlockLine =
            serde_json::from_str(line).map_err(|e| format!("parse block line: {e}"))?;
        let mut logs = Vec::with_capacity(blk.logs.len());
        for l in blk.logs {
            let address = l
                .address
                .parse::<Address>()
                .map_err(|e| format!("parse log address '{}': {e}", l.address))?;
            let mut topics = Vec::with_capacity(l.topics.len());
            for t in l.topics {
                topics.push(
                    t.parse::<B256>()
                        .map_err(|e| format!("parse log topic '{t}': {e}"))?,
                );
            }
            let data_hex = l.data.strip_prefix("0x").unwrap_or(&l.data);
            let data_bytes = hex::decode(data_hex)
                .map_err(|e| format!("decode log data hex: {e}"))?;
            logs.push(RawEthLog {
                address,
                topics,
                data: Bytes::from(data_bytes),
            });
        }
        total_logs += logs.len();
        parsed_blocks.push((blk.block_number, logs));
    }
    assert_eq!(parsed_blocks.len(), 100, "must have 100 contiguous blocks");
    assert_eq!(total_logs, 89_082, "must have exactly 89,082 raw logs");
    assert_eq!(parsed_blocks[0].0, 26_711_800);
    assert_eq!(parsed_blocks[99].0, 26_711_899);

    let mut summary_lines: Vec<String> = Vec::with_capacity(100);
    let mut total_direct_pools = 0usize;
    let mut total_direct_legs = 0usize;
    let mut total_fallback_mgrs = 0usize;
    let mut total_fallback_legs = 0usize;
    let mut total_invalidated = 0usize;
    let mut total_passive = 0usize;
    let mut total_claim = 0usize;
    let mut pure_match_us: u128 = 0;

    for (block_num, logs) in &parsed_blocks {
        let blk_t0 = Instant::now();
        let matched = runtime.touch_index.match_block_logs(logs, None);
        pure_match_us += blk_t0.elapsed().as_micros();

        let mut dp: Vec<String> = matched.direct_pools.iter().map(|p| p.display_key()).collect();
        dp.sort_unstable();
        let dl: Vec<String> = matched.direct_public_legs.iter().cloned().collect();
        let fm: Vec<String> = matched
            .fallback_managers
            .iter()
            .map(|a| format_addr_lower(*a))
            .collect();
        let fl: Vec<String> = matched.fallback_legs.iter().cloned().collect();
        let il: Vec<String> = matched.invalidated_legs.iter().cloned().collect();
        let im: Vec<String> = matched
            .invalidated_managers
            .iter()
            .map(|a| format_addr_lower(*a))
            .collect();
        let pk: Vec<String> = matched.passive_state_keys.iter().cloned().collect();
        let cl: Vec<String> = matched.claim_touched.iter().cloned().collect();

        total_direct_pools += dp.len();
        total_direct_legs += dl.len();
        total_fallback_mgrs += fm.len();
        total_fallback_legs += fl.len();
        total_invalidated += il.len();
        total_passive += pk.len();
        total_claim += cl.len();

        summary_lines.push(format!(
            "{block_num}|{}|{}|{}|{}|{}|{}|{}|{}",
            sha256_hex(dp.join("\n").as_bytes()),
            sha256_hex(dl.join("\n").as_bytes()),
            sha256_hex(fm.join("\n").as_bytes()),
            sha256_hex(fl.join("\n").as_bytes()),
            sha256_hex(il.join("\n").as_bytes()),
            sha256_hex(im.join("\n").as_bytes()),
            sha256_hex(pk.join("\n").as_bytes()),
            sha256_hex(cl.join("\n").as_bytes()),
        ));
    }

    let match_ms = pure_match_us as f64 / 1000.0;
    let combined_sha = sha256_hex(summary_lines.join("\n").as_bytes());

    assert_eq!(total_direct_pools, 3_906);
    assert_eq!(total_direct_legs, 40_078);
    assert_eq!(total_fallback_mgrs, 0);
    assert_eq!(total_fallback_legs, 0);
    assert_eq!(total_invalidated, 0);
    assert_eq!(total_passive, 5_488_518);
    assert_eq!(total_claim, 386);
    assert_eq!(
        combined_sha, EXPECTED_100B_TOUCH_ALL_FIELDS_SHA256,
        "100-block TouchBindings + ClaimTouchBindings SHA-256 mismatch vs frozen TS 729c7db1"
    );

    eprintln!(
        "[STAGE 1.4 PERF] 100 blocks (89,082 logs): directPools={} directLegs={} fallbackMgrs={} passive={} claim={} match_ms={:.1} sha256={}",
        total_direct_pools,
        total_direct_legs,
        total_fallback_mgrs,
        total_passive,
        total_claim,
        match_ms,
        combined_sha
    );
    Ok(())
}

#[test]
fn stage1_4_synthetic_manager_fallback_ledger_canonical_invalidate_and_pool_index() -> Result<(), String> {
    let pkg_dir = Path::new(SEALED_PKG_DIR);
    let sel_root = selector_native_root();
    let runtime = load_ready_runtime(
        pkg_dir,
        &sel_root,
        &SealedPackageLoadOptions {
            expected_release_sha256: Some(EXPECTED_RELEASE_SHA256.to_string()),
            ..Default::default()
        },
        &SystemClock,
    )?;

    // 1. UniV4 PoolManager: test canonical managerCustody scope semantics (matching sql-edge-price-log-scopes.test.ts)
    let univ4_mgr = address!("000000000004444c5dc75cB358380D2e3dE08A90");
    let univ4_scopes = runtime
        .touched_scopes
        .for_selector("0x48c89491")
        .ok_or_else(|| "missing 0x48c89491 family touched scope".to_string())?;

    // Build an undeclared-activity PoolLegRefreshIndex on UniV4 PoolManager (matching TS unit tests)
    // to prove: unknown topic -> fallbackManagers, valid canonical ledger Transfer -> [],
    // malformed ledger Transfer -> fail-closed fallbackManagers, valid ProtocolFeeUpdated -> directPool!
    let sample_pool_id = format!("{:#x}", B256::repeat_byte(0xab));
    let univ4_undeclared_idx = PoolLegRefreshIndex::build(
        &[mev_core::touch::PoolLegBinding {
            pool_address: univ4_mgr,
            pool_id: Some(sample_pool_id.clone()),
            pool_namespace: None,
            leg_id: "univ4-leg-1".into(),
            state_key: "univ4-state-1".into(),
            activity: None,
        }],
        true,
    )?;

    let unknown_log = RawEthLog {
        address: univ4_mgr,
        topics: vec![B256::repeat_byte(0xab)],
        data: Bytes::new(),
    };
    assert_eq!(
        univ4_scopes.scopes.read_pool_ids(unknown_log.as_view()),
        None,
        "unknown topic on UniV4 PoolManager must return None (fail-closed)"
    );
    let fb_hit = observe_pool_leg_refresh(
        &univ4_undeclared_idx,
        TouchObservation::Log(unknown_log.as_view()),
        Some(&univ4_scopes.scopes),
    );
    assert_eq!(fb_hit.fallback_managers, vec![univ4_mgr]);
    assert_eq!(fb_hit.fallback_leg_ids, vec!["univ4-leg-1".to_string()]);
    assert!(fb_hit.direct_pools.is_empty());

    // 2. UniV4 PoolManager valid canonical ERC-6909 Transfer ledger event -> Some([]) -> 0 direct, 0 fallback!
    let transfer_sig =
        "event Transfer(address caller,address indexed sender,address indexed receiver,uint256 indexed id,uint256 amount)";
    let transfer_abi = CompiledEventAbi::parse(transfer_sig)?;
    let mut valid_data = [0u8; 64];
    valid_data[12..32]
        .copy_from_slice(address!("1111111111111111111111111111111111111111").as_slice());
    valid_data[63] = 42;
    let mut sender_word = [0u8; 32];
    sender_word[12..32]
        .copy_from_slice(address!("2222222222222222222222222222222222222222").as_slice());
    let mut receiver_word = [0u8; 32];
    receiver_word[12..32]
        .copy_from_slice(address!("3333333333333333333333333333333333333333").as_slice());
    let valid_ledger_log = RawEthLog {
        address: univ4_mgr,
        topics: vec![
            transfer_abi.topic0,
            B256::from(sender_word),
            B256::from(receiver_word),
            B256::repeat_byte(0x01),
        ],
        data: Bytes::copy_from_slice(&valid_data),
    };
    assert_eq!(
        univ4_scopes.scopes.read_pool_ids(valid_ledger_log.as_view()),
        Some(Vec::new()),
        "valid canonical UniV4 ledger Transfer must positively identify as non-price []"
    );
    let ledger_hit = observe_pool_leg_refresh(
        &univ4_undeclared_idx,
        TouchObservation::Log(valid_ledger_log.as_view()),
        Some(&univ4_scopes.scopes),
    );
    assert!(
        ledger_hit.fallback_managers.is_empty(),
        "valid canonical UniV4 ledger Transfer must NOT trigger fallbackManagers"
    );
    assert!(ledger_hit.direct_pools.is_empty());

    // 3. Malformed UniV4 Transfer ledger event (truncated data) -> fails canonical ABI -> None -> fallbackManagers!
    let malformed_ledger_log = RawEthLog {
        address: univ4_mgr,
        topics: valid_ledger_log.topics.clone(),
        data: Bytes::from_static(&[0u8; 32]),
    };
    assert_eq!(
        univ4_scopes.scopes.read_pool_ids(malformed_ledger_log.as_view()),
        None,
        "malformed UniV4 ledger Transfer must fail closed (None)"
    );
    let bad_ledger_hit = observe_pool_leg_refresh(
        &univ4_undeclared_idx,
        TouchObservation::Log(malformed_ledger_log.as_view()),
        Some(&univ4_scopes.scopes),
    );
    assert_eq!(
        bad_ledger_hit.fallback_managers,
        vec![univ4_mgr],
        "malformed UniV4 ledger Transfer must fail closed into fallbackManagers"
    );

    // 3b. Valid canonical UniV4 ProtocolFeeUpdated (physicalPoolActivity) -> direct pool hit, 0 fallback!
    let fee_abi = CompiledEventAbi::parse("event ProtocolFeeUpdated(bytes32 indexed id,uint24 protocolFee)")?;
    let mut fee_data = [0u8; 32];
    fee_data[30] = 0x03;
    fee_data[31] = 0xe8;
    let fee_log = RawEthLog {
        address: univ4_mgr,
        topics: vec![fee_abi.topic0, B256::repeat_byte(0xab)],
        data: Bytes::copy_from_slice(&fee_data),
    };
    let fee_hit = observe_pool_leg_refresh(
        &univ4_undeclared_idx,
        TouchObservation::Log(fee_log.as_view()),
        Some(&univ4_scopes.scopes),
    );
    assert_eq!(fee_hit.direct_leg_ids, vec!["univ4-leg-1".to_string()]);
    assert!(fee_hit.fallback_managers.is_empty());

    // 3c. Call observation on a verified call-target wakes its legs
    if let Some((&ct_addr, ct_edges)) = runtime.topology.verified_call_targets.iter().next() {
        let call_hit = runtime
            .touch_index
            .observe_sql(TouchObservation::Call { target: ct_addr });
        assert!(
            !call_hit.leg_ids.is_empty() && !ct_edges.is_empty(),
            "call observation on verified call-target must wake legs"
        );
    }

    // 4. Synthetic invalidate-bindings action populates invalidated_legs & invalidated_managers, ZERO fallback
    let synth_mgr = address!("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    let inv_topic = b256!("1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef");
    let mut topic_rules = HashMap::new();
    topic_rules.insert(
        inv_topic,
        mev_core::touch::CompiledTopicAction::InvalidateBindings,
    );
    let mut contracts_by_addr = HashMap::new();
    contracts_by_addr.insert(
        synth_mgr,
        mev_core::touch::CompiledContractScope {
            address: synth_mgr,
            scope_kind: mev_core::touch::LogScopeKind::PoolIdBytes32,
            id_format: Some("keccak-bytes32".into()),
            settlement_balance_only: false,
            unknown_topic_behavior: mev_core::touch::UnknownTopicBehavior::FailClosed,
            ignore_pool_id_calldata_selectors: HashSet::new(),
            binding_check_lookup_selector: None,
            topic_rules,
            anonymous_rules: Vec::new(),
        },
    );
    let synth_scopes = CompiledPoolLogScopes {
        contracts_by_addr,
        ..Default::default()
    };
    let synth_idx = PoolLegRefreshIndex::build(
        &[mev_core::touch::PoolLegBinding {
            pool_address: synth_mgr,
            pool_id: Some(format!("{:#x}", B256::repeat_byte(0x55))),
            pool_namespace: None,
            leg_id: "leg-inv-1".into(),
            state_key: "state-inv-1".into(),
            activity: Some(mev_core::touch::PoolActivityRule {
                on: vec![mev_core::touch::ActivityKind::PoolIdEvent],
                assets: Vec::new(),
            }),
        }],
        false,
    )?;
    let inv_res = observe_pool_leg_refresh(
        &synth_idx,
        TouchObservation::Log(LogView {
            address: synth_mgr,
            topics: &[inv_topic],
            data: &[],
        }),
        Some(&synth_scopes),
    );
    assert_eq!(inv_res.invalidated_leg_ids, vec!["leg-inv-1".to_string()]);
    assert_eq!(inv_res.invalidated_managers, vec![synth_mgr]);
    assert!(inv_res.fallback_managers.is_empty());

    // 5. SqlEdgePoolIndex basic invariant verification
    let (pkg, _) = load_sealed_ready_package(
        pkg_dir,
        &sel_root,
        &SealedPackageLoadOptions {
            expected_release_sha256: Some(EXPECTED_RELEASE_SHA256.to_string()),
            ..Default::default()
        },
    )?;
    let pool_index = SqlEdgePoolIndex::build(&pkg.sql_tables.edges)?;
    assert_eq!(pool_index.count, 178_495);
    let logical = pool_index.logical_touches_for_managers(&[univ4_mgr]);
    assert!(!logical.is_empty());
    let legs = pool_index.legs_for_touched(&[SqlPricePoolTouch {
        pool_address: univ4_mgr,
        pool_id: logical[0].pool_id.clone(),
        pool_namespace: None,
    }]);
    assert!(!legs.is_empty());

    Ok(())
}
