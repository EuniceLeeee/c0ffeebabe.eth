//! Wave R2 Track 1 (`w2-l0-pricing`) Hard Fact Gates:
//! - Stage 2A.1: Byte-exact decode & re-encode roundtrip of ALL 140 Stage 0 `price-continuation/`
//!   binary files (`baseline-*.bin` + `delta-1..139.bin`, 233,811 delta rows across all 103 active
//!   Package B blocks `26708684..=26708786`) + exact `continuationIdentity` SHA-256
//!   (`8f34954d28ee247378cf225a7420c31b8d109a5d801cbe07c59811f8d1ae4562`) + EIP-7702 activity.
//! - Stage 2A.2: Strict `0 wei` 1:1 exact re-probing of real Stage 0 L0 edges across representative
//!   blocks in `26708684..=26708786` (UniV2 `0x022c0d9f`, UniV3 `0x128acb08`, UniV4 `0x48c89491`,
//!   ERC-4626 `0x6e553f65` & `0xba087652`) via `mev-revm` + `mev-selector-vm` against the offline
//!   SQLite fixture (0 Alchemy CU), plus `<99%` partial-fill rejection 1:1, exact rational
//!   `tokenToWethRatios` `(num, den)` 1:1, `disabledEdgeIds` 1:1, dual SQLite fixtures, R-29 thread
//!   discipline, and RPC utilities.
//! - Stage 2A.3 & R-25: Real two-block `H -> H+1` (`26708708 -> 26708709`) zero-log dynamic
//!   `force_refresh_keys` test on real UniV4 `0x48c89491` edge + `2,048` cap enforcement +
//!   uncontaminated `continuationIdentity` / persisted L0 `touched` + same-height Reorg
//!   (`Hash-A -> Hash-B`) rollback & recomputation.
//! - Stage 2A.4: Zero-copy `Arc<StaticTopology>` pointer preservation (`Arc::ptr_eq`) on full
//!   `178,495`-edge topology with incremental `QuoteOverlay` build + atomic swap `< 20 ms`.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

use alloy_primitives::{Address, B256, Bytes, U256, keccak256};
use indexmap::IndexMap;
use mev_contracts::{
    BlockHeaderSummary, BlockSnapshot, EdgeQuoteEntry, QuoteOverlay, RuntimeClock,
    SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP, ShardedQuoteMap, StaticEdgeRecord, StaticTopology,
    TokenMarkRate, VirtualClock,
};
use mev_core::pricing::{
    AlchemyRpcMeter, AlchemyWsEventKind, BlockPricingInput, EdgeProbeRequest, EdgeProbeResult,
    EffectiveMidStatus, GzipRpcConfig, L0EdgeQuoter, L0PricingApplyError, L0PricingConfig,
    L0PricingEngine, LiveMdbxStateBackend, MAX_DYNAMIC_FORCE_REFRESH_EDGE_IDS,
    OfflineSqliteStateBackend, OfflineSqliteStateFixture, OverlayPublishMode, OverlayStateDb,
    PinnedRevmExecutor, PinnedStateProvider, PoolStateCache, PricingKernelContext,
    PricingStateError, RevmSingleLegQuoter, RpcErrorCategory, RpcErrorInfo, TypedBlockTransaction,
    TypedEip7702Authorization, TypedEthereumBlockEnvelope, classify_rpc_error,
    eip7702_authorization_sighash, ethereum_block_activity_coverage, is_partial_fill_quote_u256,
    prepare_gzip_json_rpc_body, read_continuation_delta, recover_eip7702_authority,
    resolve_dynamic_force_refresh_inputs, token_to_weth_u256_ratios, verify_continuation_directory,
};
use mev_core::touch::{
    BlockTouchMatchResult, BlockTouchSet, CompiledPoolLogScopes, PoolLegBinding,
    PoolLegRefreshIndex, ScopedPoolLegDispatcher, ScopedPoolLegSlice, TouchIndex,
};
use mev_graph_enum::closure::canonical_cycle_route_key;
use mev_graph_enum::unified::{
    UnifiedEnumKernel, UnifiedEnumMode, UnifiedEnumQuery, UnifiedEnumTable,
};
use mev_revm::state_db::StateDbConfig;
use mev_revm::StateDb;
use mev_selector_vm::declarative_execution::DeclarativeExecutionOptions;
use mev_selector_vm::declarative_values::DeclVal;
use mev_selector_vm::definition::SelectorNativeCatalog;
use mev_selector_vm::json_bridge::json_to_decl;
use mev_selector_vm::runtime::CompiledSelectorProgramRuntime;
use num_bigint::BigInt;
use secp256k1::{Message, Secp256k1, SecretKey};
use serde_json::{Value, json};

const STAGE0_CONT_DIR: &str =
    "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-b-dryrun/price-continuation";
const STAGE0_CONFIG_JSON: &str =
    "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-b-dryrun/config.json";
const PACKAGE_B_SQLITE: &str =
    "/mnt/reth/golden-stage0-state/r20261225-729c7db1/package-b-state-fixture/state-snapshot-26708683-26708787.sqlite";
const RECENT_100B_SQLITE: &str =
    "/mnt/reth/golden-stage0-state/r20261225-729c7db1/recent-100b-logs-fixture/state-snapshot-26711799-26711899.sqlite";

fn selector_native_dir() -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .expect("crates/mev-core -> workspace root")
        .join("listener/src/searcher/venues/selector-native")
}

const EXPECTED_STAGE0_CONTINUATION_IDENTITY: &str =
    "8f34954d28ee247378cf225a7420c31b8d109a5d801cbe07c59811f8d1ae4562";
const BOTVM_EXECUTOR: &str = "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9";
const BOTVM_OWNER: &str = "0xb8578b6de173c8554ff0390db5a7effa567dda3c";
const BOTVM_CODE_HASH: &str =
    "0x1a62607778fe3c1c1af0a32626e39ed53d7141cc3cae1554f0fe6a835003c914";

const WETH: &str = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const USDT: &str = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const USDC: &str = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const DAI: &str = "0x6b175474e89094c44da98b954eedeac495271d0f";
const AAVE: &str = "0x7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9";
const USDE: &str = "0x4c9edd5852cd905f086c759e8383e09bff1e68b3";
const SUSDE: &str = "0x9d39a5de30e57443bff2a8307a4256c8797a3497";
const V4_POOL_MANAGER: &str = "0x000000000004444c5dc75cb358380d2e3de08a90";
const CURVE_3POOL: &str = "0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7";

const EDGE_UNIV2_WETH_USDT: &str =
    "candidate-edge:v1:03e49026fd9be240c57b795f1c8efebe13fb0143891ad387846c94ab3f8a079f";
const POOL_UNIV2_WETH_USDT: &str = "0x0d4a11d5eeaac28ec3f61d100daf4d40471f1852";

const EDGE_UNIV2_USDC_WETH: &str =
    "candidate-edge:v1:1eb3c8d811e5c3b05e3a7a588bb3e8e3439be2157a87de2ba0987e61980f5291";
const POOL_UNIV2_USDC_WETH: &str = "0xb4e16d0168e52d35cacd2c6185b44281ec28c9dc";

const EDGE_UNIV3_WETH_USDT: &str =
    "candidate-edge:v1:b4fe1d1cd9730e48082113b2239d80b2d0e4589351b99001242dfccce3abeba6";
const POOL_UNIV3_WETH_USDT: &str = "0x11b815efb8f581194ae79006d24e0d814b7697f6";

const EDGE_UNIV3_USDC_WETH: &str =
    "candidate-edge:v1:f679c50f30b12c0136f1ed3b6be4b92a448b0c099caaeae69bf060ecb456e1ae";
const POOL_UNIV3_USDC_WETH: &str = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640";

const EDGE_UNIV4_WETH_AAVE: &str =
    "candidate-edge:v1:addf1cf7aa36e29d0955aaf94ee80cf55c6759df9634dff829e0d087042d079d";
const UNIV4_POOL_ID_AAVE_WETH: &str =
    "0x08cdcb8c17227b42f19f50da657bc65f69fbd022c07f7356eb567432aeb8edd0";
const UNIV4_HOOK_AAVE_WETH: &str = "0xaca723f2a5e234984091679505c677822a8a2888";

const EDGE_UNIV4_WETH_USDT: &str =
    "candidate-edge:v1:a7d740ef81eae30ee9c8bd8c7aa708f9fd1c0ccda5aeaaf22ce551a8b34c4253";
const UNIV4_POOL_ID_WETH_USDT: &str =
    "0x08d720184a3c45673a9664e8f34508cf773207313abb7f8d632b7ed4b5c02b98";
const UNIV4_HOOK_WETH_USDT: &str = "0x9338644744b78a28db36cbf535c7d4e4eb17a888";

const EDGE_CURVE_3POOL_DAI_USDC: &str =
    "candidate-edge:v1:9b6656f98e20e630c027924c68a6f0e65235627cc3c91a9f0a7a0bbb9d2dff7e";
const EDGE_CURVE_3POOL_USDC_USDT: &str =
    "candidate-edge:v1:53343116cdc484d2c057a4e1fee5f3298f313e7768d0728cb794889bd2757a9d";

const EDGE_ERC4626_SUSDE_DEP: &str =
    "candidate-edge:v1:929d9e1aa375cd849bb8dd70f793011bd5e40ef4dd356333fe2bb740b7c8e74a";
const EDGE_ERC4626_SUSDE_RED: &str =
    "candidate-edge:v1:54d3cc7ed0a30391eee2c049543f48c3398f61645e445e3adcd06f3b6da867ec";

fn bi(s: &str) -> Value {
    json!({ "$bigint": s })
}

fn tagged_json_to_decl(v: &Value) -> DeclVal {
    match v {
        Value::Object(map) if map.len() == 1 && map.contains_key("$bigint") => {
            let s = map["$bigint"].as_str().expect("$bigint string");
            DeclVal::BigInt(s.parse::<BigInt>().expect("valid bigint"))
        }
        Value::Object(map) => {
            let mut out = IndexMap::with_capacity(map.len());
            for (k, val) in map {
                out.insert(k.clone(), tagged_json_to_decl(val));
            }
            DeclVal::Object(out)
        }
        Value::Array(arr) => DeclVal::Array(arr.iter().map(tagged_json_to_decl).collect()),
        _ => json_to_decl(v),
    }
}

fn compile_subscript_calldata(
    catalog: &SelectorNativeCatalog,
    selector: &str,
    program_id: Option<&str>,
    input_json: &Value,
    amount_in: U256,
) -> Vec<u8> {
    let bundle = catalog
        .families
        .get(selector)
        .unwrap_or_else(|| panic!("missing selector family {selector}"));
    let progs = bundle.execution_programs();
    let prog = match program_id {
        Some(pid) => progs
            .iter()
            .copied()
            .find(|p| p.program_id == pid)
            .unwrap_or_else(|| panic!("missing program {pid} in {selector}")),
        None => progs[0],
    };
    let rt = CompiledSelectorProgramRuntime::compile(bundle, prog)
        .unwrap_or_else(|e| panic!("compile {selector}/{}: {e}", prog.program_id));
    let DeclVal::Object(env_map) = tagged_json_to_decl(input_json) else {
        panic!("input json must be object");
    };
    let amt_bi = amount_in
        .to_string()
        .parse::<BigInt>()
        .expect("u256 decimal bigint");
    rt.build_subscript_probe_calldata(
        &env_map,
        &amt_bi,
        Some(&DeclarativeExecutionOptions::default()),
    )
    .unwrap_or_else(|e| panic!("build_subscript_probe_calldata {selector}: {e}"))
}

fn base_probe_env(target: &str, token_in: &str, token_out: &str, direction: &str) -> Value {
    json!({
        "executor": BOTVM_EXECUTOR,
        "recipient": BOTVM_EXECUTOR,
        "externalRecipient": false,
        "directSettlement": false,
        "deferredSettlement": false,
        "settlementRequested": false,
        "minAmountOut": bi("1"),
        "target": target,
        "tokenIn": token_in,
        "tokenOut": token_out,
        "direction": direction,
        "descriptor": {
            "target": target,
            "pool": target,
            "poolAddress": target,
            "vault": target,
            "tokenIn": token_in,
            "tokenOut": token_out,
            "token0": token_in,
            "token1": token_out,
            "hookData": "0x",
            "quoteModel": {
                "kind": "constant-product",
                "feeNum": bi("997"),
                "feeDen": bi("1000"),
                "feeBps": bi("30"),
            },
            "feeRule": { "kind": "constant-bps", "feeBps": bi("30") },
            "managerBinding": { "manager": V4_POOL_MANAGER },
        },
        "route": {
            "pool": target,
            "tokenIn": token_in,
            "tokenOut": token_out,
            "direction": direction,
            "target": target,
            "manager": V4_POOL_MANAGER,
        },
        "context": {
            "blockNumber": bi("26708684"),
            "timestamp": bi("1798217567"),
            "chainId": bi("1"),
        },
        "source": {
            "number": 26708684,
            "hash": format!("0x{}", "aa".repeat(32)),
            "generation": 1,
        },
        "facts": {},
        "state": {},
    })
}

fn build_univ4_aave_weth_env() -> Value {
    let mut env = base_probe_env(V4_POOL_MANAGER, WETH, AAVE, "one-for-zero");
    env["descriptor"]["poolId"] = json!(UNIV4_POOL_ID_AAVE_WETH);
    env["descriptor"]["poolKey"] = json!({
        "currency0": AAVE,
        "currency1": WETH,
        "fee": 8_388_608_u64,
        "tickSpacing": 10_i64,
        "hooks": UNIV4_HOOK_AAVE_WETH,
    });
    env["descriptor"]["allowNativeToken"] = json!(true);
    env["route"]["poolId"] = json!(UNIV4_POOL_ID_AAVE_WETH);
    env["route"]["poolKey"] = env["descriptor"]["poolKey"].clone();
    env["route"]["zeroForOne"] = json!(false);
    env
}

fn build_curve_3pool_env(token_in: &str, token_out: &str, in_idx: &str, out_idx: &str) -> Value {
    let mut env = base_probe_env(CURVE_3POOL, token_in, token_out, &format!("{in_idx}->{out_idx}"));
    env["route"]["inIndex"] = bi(in_idx);
    env["route"]["outIndex"] = bi(out_idx);
    env
}

fn build_univ4_weth_usdt_env() -> Value {
    let mut env = base_probe_env(V4_POOL_MANAGER, WETH, USDT, "zero-for-one");
    env["descriptor"]["poolId"] = json!(UNIV4_POOL_ID_WETH_USDT);
    env["descriptor"]["poolKey"] = json!({
        "currency0": WETH,
        "currency1": USDT,
        "fee": 100_u64,
        "tickSpacing": 1_i64,
        "hooks": UNIV4_HOOK_WETH_USDT,
    });
    env["descriptor"]["allowNativeToken"] = json!(true);
    env["route"]["poolId"] = json!(UNIV4_POOL_ID_WETH_USDT);
    env["route"]["poolKey"] = env["descriptor"]["poolKey"].clone();
    env["route"]["zeroForOne"] = json!(true);
    env
}

/// Loads `(amountIn, amountOut)` ground truth for a batch of `(block_number, edge_id)` queries
/// directly from Stage 0 `price-continuation/delta-*.bin` files in one pass.
fn load_stage0_delta_quotes(
    queries: &[(u64, &str)],
) -> BTreeMap<(u64, String), (U256, U256)> {
    let wanted_blocks: BTreeSet<u64> = queries.iter().map(|(b, _)| *b).collect();
    let wanted_edges: BTreeSet<&str> = queries.iter().map(|(_, e)| *e).collect();
    let mut out = BTreeMap::new();
    let dir = Path::new(STAGE0_CONT_DIR);
    for entry in std::fs::read_dir(dir).expect("read price-continuation dir") {
        let entry = entry.expect("dir entry");
        let name = entry.file_name();
        let Some(ns) = name.to_str() else { continue };
        if !ns.starts_with("delta-") || !ns.ends_with(".bin") {
            continue;
        }
        // Fast pre-filter: delta-37 is block 26708684, delta-139 is block 26708786.
        let seq: u64 = ns
            .strip_prefix("delta-")
            .and_then(|rest| rest.split('-').next())
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        if seq < 37 {
            continue;
        }
        let approx_blk = 26_708_647 + seq;
        if !wanted_blocks
            .iter()
            .any(|b| b.abs_diff(approx_blk) <= 2)
        {
            continue;
        }
        let (_, rec) = read_continuation_delta(&entry.path())
            .unwrap_or_else(|e| panic!("decode {ns}: {e}"));
        if !wanted_blocks.contains(&rec.source.number) {
            continue;
        }
        for row in rec.updates {
            if wanted_edges.contains(row.edge_id.as_str()) {
                if let (Some(ai), Some(ao)) = (row.amount_in, row.amount_out) {
                    out.insert((rec.source.number, row.edge_id), (ai, ao));
                }
            }
        }
    }
    out
}

fn load_stage0_delta_quote(block_number: u64, edge_id: &str) -> (U256, U256) {
    let map = load_stage0_delta_quotes(&[(block_number, edge_id)]);
    *map.get(&(block_number, edge_id.to_string()))
        .unwrap_or_else(|| panic!("Stage 0 delta quote not found for ({block_number}, {edge_id})"))
}

fn make_topology_edge(
    edge_id: &str,
    pool_address: Address,
    token_in: Address,
    token_out: Address,
    state_resource_key: &str,
) -> StaticEdgeRecord {
    StaticEdgeRecord {
        edge_id: edge_id.to_string(),
        instance_key: edge_id.to_string(),
        pool_address,
        token_in,
        token_out,
        state_resource_key: state_resource_key.to_string(),
        conflict_resources: vec![state_resource_key.to_string()],
        is_standby: false,
        is_protocol: false,
        conversion: true,
        leaves_standing_position: false,
        slot_kind: "swap".into(),
        protocol_action: None,
        edge_kind: "swap".into(),
    }
}

fn initial_snapshot_for(
    topology: Arc<StaticTopology>,
    header: &BlockHeaderSummary,
    quotes: BTreeMap<String, EdgeQuoteEntry>,
) -> Arc<BlockSnapshot> {
    Arc::new(BlockSnapshot {
        execution_epoch: 1,
        graph_generation: 1,
        block_number: header.number,
        block_hash: header.hash,
        parent_hash: header.parent_hash,
        timestamp_sec: header.timestamp_sec,
        base_fee_per_gas_wei: header.base_fee_per_gas_wei,
        next_base_fee_wei: header.base_fee_per_gas_wei,
        gas_limit: header.gas_limit,
        gas_used: header.gas_used,
        static_topology: topology,
        quote_overlay: Arc::new(QuoteOverlay {
            block_number: header.number,
            block_hash: header.hash,
            quotes: ShardedQuoteMap::from_btree_map(&quotes),
            changed_edge_ids: BTreeSet::new(),
            removed_edge_ids: BTreeSet::new(),
            disabled_edge_ids: BTreeSet::new(),
            token_to_weth_ratios: BTreeMap::new(),
            force_refresh_edge_ids: BTreeSet::new(),
        }),
    })
}

// ─── Stage 2A.1: All 140 Continuation Files + Exact SHA-256 Identity + EIP-7702 ──

#[test]
fn stage2a_1_continuation_all_140_files_roundtrip_identity_and_eip7702() {
    let cont_dir = Path::new(STAGE0_CONT_DIR);
    assert!(cont_dir.is_dir(), "missing Stage 0 continuation dir: {STAGE0_CONT_DIR}");

    // 1. Verify ALL 140 data files (`baseline-*.bin` + `delta-1..139.bin`) + `current.bin`
    //    with byte-exact streaming V8 v15 roundtrip and full hash-chain integrity!
    let t0 = Instant::now();
    let report = verify_continuation_directory(cont_dir)
        .expect("verify_continuation_directory must pass on all 140 Stage 0 files");
    let elapsed_ms = t0.elapsed().as_millis();

    assert_eq!(report.identity, EXPECTED_STAGE0_CONTINUATION_IDENTITY);
    assert_eq!(report.delta_files_verified, 139);
    assert_eq!(report.total_delta_update_rows, 233_811);
    assert_eq!(report.total_quoted_update_rows, 69_007);
    assert_eq!(report.min_delta_block, 26_708_646);
    assert_eq!(report.max_delta_block, 26_708_786);
    assert!(
        report.baseline_bytes > 900_000_000,
        "expected ~918 MiB baseline, got {} bytes",
        report.baseline_bytes
    );

    // 2. Verify pure-Rust `PricingKernelContext` normalization & `continuation_identity_from_json`
    //    determinism against immutable Stage 0 golden baseline (`package-b-dryrun/config.json`,
    //    ZERO reads of deleted `listener/src/*.ts`!).
    let stage0_cfg: Value = serde_json::from_str(
        &std::fs::read_to_string(STAGE0_CONFIG_JSON).expect("read Stage 0 config.json"),
    )
    .expect("parse Stage 0 config.json");
    assert_eq!(stage0_cfg["SEARCHER_BLOCKSCAN_ACTIVITY_MODE"], "logs");
    assert_eq!(stage0_cfg["SEARCHER_BLOCKSCAN_EFFECTIVE_WETH_INPUT"], "0.02");
    assert_eq!(stage0_cfg["SEARCHER_BLOCKSCAN_EFFECTIVE_AMOUNT_CASCADE_ENABLED"], "0");
    assert_eq!(stage0_cfg["SEARCHER_BOTVM_RAW_ENTRY"], "1");

    let ctx = PricingKernelContext {
        chain_id: "1".to_string(),
        activity_mode: "logs".to_string(),
        executor: BOTVM_EXECUTOR.to_string(),
        transaction_origin: BOTVM_OWNER.to_string(),
        executor_code: BOTVM_CODE_HASH.to_string(),
        raw_execution_entry: true,
        fixed_weth_input: Some("20000000000000000".to_string()),
        max_input_path_hops: 4,
        spread_bps: Some(10), // Ignored by L0 normalization when fixedWethInput is positive decimal!
        cascade: false,
        topology: Some("ignored-ready-topology-fingerprint".to_string()),
        sql_input_fingerprint: Some("ignored-ready-sql-input-fingerprint".to_string()),
    };
    let expected_ctx_json = r#"{"activityMode":"logs","cascade":false,"chainId":"1","executor":"0xc02fc3e648d963f146f60bceb3c5a5488eb333e9","executorCode":"0x1a62607778fe3c1c1af0a32626e39ed53d7141cc3cae1554f0fe6a835003c914","fixedWethInput":"20000000000000000","maxInputPathHops":4,"rawExecutionEntry":true,"transactionOrigin":"0xb8578b6de173c8554ff0390db5a7effa567dda3c"}"#;
    let ctx_json = ctx.normalized_json().expect("normalized_json");
    assert_eq!(
        ctx_json, expected_ctx_json,
        "L0 PricingKernelContext normalized JSON must match Stage 0 canonical serialization 1:1"
    );

    // Confirm Ready-only fields & spreadBps (under fixedWethInput) do not alter L0 identity:
    let mut ctx_variant = ctx.clone();
    ctx_variant.spread_bps = Some(999);
    ctx_variant.topology = Some("different-ready-release".to_string());
    ctx_variant.sql_input_fingerprint = None;
    assert_eq!(
        ctx_variant.normalized_json().expect("variant normalized_json"),
        ctx_json
    );

    // Verify `compute_identity` on an ephemeral pure-Rust synthetic fixture dir (zero `listener/src/*.ts` reads!):
    let synth_root = std::env::temp_dir().join(format!(
        "mev_stage2a_kernel_ident_{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&synth_root);
    std::fs::create_dir_all(synth_root.join("searcher/venues/selector-native/selector-022c0d9f-family"))
        .expect("mkdir synth selector-native");
    std::fs::write(synth_root.join("encoder.ts"), b"export const v = 1;\n").expect("write included");
    std::fs::write(synth_root.join("searcher/main.ts"), b"excluded online entry\n").expect("write excluded");
    std::fs::write(
        synth_root.join("searcher/venues/selector-native/selector-022c0d9f-family/selector-022c0d9f.json"),
        b"{\"ignored\":true}\n",
    )
    .expect("write excluded family json");

    let synth_id_a = ctx.compute_identity(&synth_root).expect("synth compute_identity");
    assert_eq!(synth_id_a.len(), 64);
    assert_eq!(
        ctx_variant.compute_identity(&synth_root).expect("synth variant"),
        synth_id_a
    );
    // Mutating an excluded file must NOT alter identity; mutating an included file MUST alter it!
    std::fs::write(synth_root.join("searcher/main.ts"), b"mutated excluded\n").expect("mutate excluded");
    assert_eq!(ctx.compute_identity(&synth_root).expect("after excluded mutate"), synth_id_a);
    std::fs::write(synth_root.join("encoder.ts"), b"export const v = 2;\n").expect("mutate included");
    let synth_id_b = ctx.compute_identity(&synth_root).expect("after included mutate");
    assert_ne!(synth_id_a, synth_id_b);
    let _ = std::fs::remove_dir_all(&synth_root);

    // 3. EIP-7702 Authorization RLP + secp256k1 sig recovery & Prague/Osaka block activity coverage:
    let secp = Secp256k1::new();
    let sk_bytes = [0x42u8; 32];
    let sk = SecretKey::from_byte_array(sk_bytes).expect("valid secret key");
    let pk = secp256k1::PublicKey::from_secret_key(&secp, &sk);
    let pk_uncompressed = pk.serialize_uncompressed();
    let expected_authority = Address::from_slice(&keccak256(&pk_uncompressed[1..]).as_slice()[12..]);
    let delegate_addr: Address = BOTVM_EXECUTOR.parse().expect("delegate");

    let sighash = eip7702_authorization_sighash(U256::from(1u64), delegate_addr, 7);
    let msg = Message::from_digest(sighash.0);
    let (rec_id, compact) = secp
        .sign_ecdsa_recoverable(msg, &sk)
        .serialize_compact();
    let auth = TypedEip7702Authorization {
        chain_id: U256::from(1u64),
        address: delegate_addr,
        nonce: 7,
        y_parity: i32::from(rec_id) as u8,
        r: U256::from_be_slice(&compact[0..32]),
        s: U256::from_be_slice(&compact[32..64]),
    };
    let recovered = recover_eip7702_authority(&auth).expect("recover EIP-7702 authority");
    assert_eq!(recovered, expected_authority);

    let fixture = OfflineSqliteStateFixture::open_readonly(PACKAGE_B_SQLITE).expect("open sqlite");
    let hdr = fixture.block_header(26_708_684).expect("header 26708684");
    let tx_to: Address = POOL_UNIV2_WETH_USDT.parse().expect("v2 pool");
    let tx_hash = keccak256(b"stage2a-eip7702-type4-tx");
    let activity = ethereum_block_activity_coverage(
        U256::from(1u64),
        &TypedEthereumBlockEnvelope {
            hash: hdr.hash,
            number: hdr.number,
            timestamp: hdr.timestamp_sec,
            miner: Address::ZERO,
            difficulty_is_zero: true,
            nonce_is_zero_8b: true,
            sha3_uncles: mev_core::pricing::EMPTY_UNCLES_HASH,
            uncles_empty: true,
            logs_bloom_valid: true,
            extra_data: Bytes::new(),
            gas_limit: hdr.gas_limit.max(30_000_000),
            gas_used: hdr.gas_used.min(hdr.gas_limit.max(30_000_000)),
            withdrawal_addresses: vec![],
            transactions: vec![TypedBlockTransaction {
                hash: tx_hash,
                tx_type: 4,
                block_hash: hdr.hash,
                block_number: hdr.number,
                block_timestamp: Some(hdr.timestamp_sec),
                transaction_index: 0,
                to: Some(tx_to),
                chain_id: Some(U256::from(1u64)),
                y_parity: Some(0),
                has_access_list: true,
                has_eip1559_fees: true,
                has_blob_fields: false,
                blob_versioned_hashes: None,
                authorization_list: Some(vec![auth]),
            }],
        },
    )
    .expect("ethereum_block_activity_coverage");

    assert!(
        activity.passive_touched_addresses.contains(&expected_authority),
        "recovered EIP-7702 authority must be included in passive_touched_addresses"
    );
    assert_eq!(
        activity.transaction_hashes,
        vec![tx_hash],
        "tx hash must be included in transaction_hashes"
    );
    assert!(
        activity.passive_touched_addresses.contains(&mev_core::pricing::OSAKA_ADDITIONAL_PRECOMPILE),
        "post-Osaka block 26708684 must include Osaka additional precompile"
    );

    eprintln!(
        "[Stage 2A.1 PASS] 140/140 binary continuation files byte-exact roundtrip in {elapsed_ms} ms \
         (baseline={} bytes, deltas={}, rows={}, quoted={}, blocks={}..={}, identity={})",
        report.baseline_bytes,
        report.delta_files_verified,
        report.total_delta_update_rows,
        report.total_quoted_update_rows,
        report.min_delta_block,
        report.max_delta_block,
        report.identity,
    );
}

// ─── Stage 2A.2: Strict 0-wei Exact Re-Probe + Partial-Fill + Ratios + Disabled + R-29 ──

#[test]
fn stage2a_2_incremental_pricing_0_wei_reprobe_partial_fill_ratios_disabled_and_r29() {
    let fixture = OfflineSqliteStateFixture::open_readonly(PACKAGE_B_SQLITE)
        .expect("open package-b sqlite fixture");
    let catalog = SelectorNativeCatalog::load_from_dir(selector_native_dir())
        .expect("load 177 declarative selector families");
    let executor: Address = BOTVM_EXECUTOR.parse().expect("executor");
    let weth: Address = WETH.parse().expect("weth");
    let usdt: Address = USDT.parse().expect("usdt");
    let usdc: Address = USDC.parse().expect("usdc");
    let aave: Address = AAVE.parse().expect("aave");
    let clock = VirtualClock::new(1_798_217_600_000);

    let cache = Arc::new(PoolStateCache::new(B256::ZERO, 16_384));
    let vm = PinnedRevmExecutor::new(Arc::clone(&cache));

    // 1. Re-probe real Stage 0 L0 edges across multiple representative blocks in 26708684..=26708786
    //    and assert `(amountInRaw, amountOutRaw)` == Stage 0 `delta-*.bin` to STRICT `0 wei`!
    struct RealProbeCase {
        label: &'static str,
        block_number: u64,
        edge_id: &'static str,
        selector: &'static str,
        program_id: Option<&'static str>,
        token_in: &'static str,
        token_out: &'static str,
        env: Value,
    }

    let cases = vec![
        RealProbeCase {
            label: "UniV2 WETH->USDT @ 26708684",
            block_number: 26_708_684,
            edge_id: EDGE_UNIV2_WETH_USDT,
            selector: "0x022c0d9f",
            program_id: Some("v2-swap"),
            token_in: WETH,
            token_out: USDT,
            env: base_probe_env(POOL_UNIV2_WETH_USDT, WETH, USDT, "zero-for-one"),
        },
        RealProbeCase {
            label: "UniV2 WETH->USDT @ 26708711",
            block_number: 26_708_711,
            edge_id: EDGE_UNIV2_WETH_USDT,
            selector: "0x022c0d9f",
            program_id: Some("v2-swap"),
            token_in: WETH,
            token_out: USDT,
            env: base_probe_env(POOL_UNIV2_WETH_USDT, WETH, USDT, "zero-for-one"),
        },
        RealProbeCase {
            label: "UniV2 WETH->USDT @ 26708712",
            block_number: 26_708_712,
            edge_id: EDGE_UNIV2_WETH_USDT,
            selector: "0x022c0d9f",
            program_id: Some("v2-swap"),
            token_in: WETH,
            token_out: USDT,
            env: base_probe_env(POOL_UNIV2_WETH_USDT, WETH, USDT, "zero-for-one"),
        },
        RealProbeCase {
            label: "UniV3 WETH->USDT @ 26708684",
            block_number: 26_708_684,
            edge_id: EDGE_UNIV3_WETH_USDT,
            selector: "0x128acb08",
            program_id: Some("v3-swap"),
            token_in: WETH,
            token_out: USDT,
            env: base_probe_env(POOL_UNIV3_WETH_USDT, WETH, USDT, "zero-for-one"),
        },
        RealProbeCase {
            label: "UniV3 WETH->USDT @ 26708685",
            block_number: 26_708_685,
            edge_id: EDGE_UNIV3_WETH_USDT,
            selector: "0x128acb08",
            program_id: Some("v3-swap"),
            token_in: WETH,
            token_out: USDT,
            env: base_probe_env(POOL_UNIV3_WETH_USDT, WETH, USDT, "zero-for-one"),
        },
        RealProbeCase {
            label: "UniV4 (hook 0xaca7) WETH->AAVE @ 26708708",
            block_number: 26_708_708,
            edge_id: EDGE_UNIV4_WETH_AAVE,
            selector: "0x48c89491",
            program_id: Some("v4-unlock"),
            token_in: WETH,
            token_out: AAVE,
            env: build_univ4_aave_weth_env(),
        },
        RealProbeCase {
            label: "UniV4 (hook 0xaca7) WETH->AAVE @ 26708709",
            block_number: 26_708_709,
            edge_id: EDGE_UNIV4_WETH_AAVE,
            selector: "0x48c89491",
            program_id: Some("v4-unlock"),
            token_in: WETH,
            token_out: AAVE,
            env: build_univ4_aave_weth_env(),
        },
        RealProbeCase {
            label: "UniV4 (hook 0x9338) WETH->USDT @ 26708699",
            block_number: 26_708_699,
            edge_id: EDGE_UNIV4_WETH_USDT,
            selector: "0x48c89491",
            program_id: Some("v4-unlock"),
            token_in: WETH,
            token_out: USDT,
            env: build_univ4_weth_usdt_env(),
        },
        RealProbeCase {
            label: "UniV4 (hook 0x9338) WETH->USDT @ 26708700",
            block_number: 26_708_700,
            edge_id: EDGE_UNIV4_WETH_USDT,
            selector: "0x48c89491",
            program_id: Some("v4-unlock"),
            token_in: WETH,
            token_out: USDT,
            env: build_univ4_weth_usdt_env(),
        },
        RealProbeCase {
            label: "UniV2 USDC->WETH @ 26708696",
            block_number: 26_708_696,
            edge_id: EDGE_UNIV2_USDC_WETH,
            selector: "0x022c0d9f",
            program_id: Some("v2-swap"),
            token_in: USDC,
            token_out: WETH,
            env: base_probe_env(POOL_UNIV2_USDC_WETH, USDC, WETH, "zero-for-one"),
        },
        RealProbeCase {
            label: "UniV3 USDC->WETH @ 26708684",
            block_number: 26_708_684,
            edge_id: EDGE_UNIV3_USDC_WETH,
            selector: "0x128acb08",
            program_id: Some("v3-swap"),
            token_in: USDC,
            token_out: WETH,
            env: base_probe_env(POOL_UNIV3_USDC_WETH, USDC, WETH, "zero-for-one"),
        },
        RealProbeCase {
            label: "Curve 3pool DAI->USDC @ 26708689",
            block_number: 26_708_689,
            edge_id: EDGE_CURVE_3POOL_DAI_USDC,
            selector: "0x3df02124",
            program_id: Some("curve-exchange"),
            token_in: DAI,
            token_out: USDC,
            env: build_curve_3pool_env(DAI, USDC, "0", "1"),
        },
        RealProbeCase {
            label: "Curve 3pool USDC->USDT @ 26708689",
            block_number: 26_708_689,
            edge_id: EDGE_CURVE_3POOL_USDC_USDT,
            selector: "0x3df02124",
            program_id: Some("curve-exchange-3coin"),
            token_in: USDC,
            token_out: USDT,
            env: build_curve_3pool_env(USDC, USDT, "1", "2"),
        },
        RealProbeCase {
            label: "ERC-4626 deposit USDe->sUSDe @ 26708698",
            block_number: 26_708_698,
            edge_id: EDGE_ERC4626_SUSDE_DEP,
            selector: "0x6e553f65",
            program_id: None,
            token_in: USDE,
            token_out: SUSDE,
            env: base_probe_env(SUSDE, USDE, SUSDE, "0->1"),
        },
        RealProbeCase {
            label: "ERC-4626 redeem sUSDe->USDe @ 26708698",
            block_number: 26_708_698,
            edge_id: EDGE_ERC4626_SUSDE_RED,
            selector: "0xba087652",
            program_id: None,
            token_in: SUSDE,
            token_out: USDE,
            env: base_probe_env(SUSDE, SUSDE, USDE, "0->1"),
        },
    ];

    let query_list: Vec<(u64, &str)> = cases.iter().map(|c| (c.block_number, c.edge_id)).collect();
    let stage0_quotes = load_stage0_delta_quotes(&query_list);

    let mut exact_0_wei_probes = 0usize;
    let mut probed_usdc_to_weth_in = U256::ZERO;
    let mut probed_usdc_to_weth_out = U256::ZERO;
    let mut probed_dai_to_usdc_in = U256::ZERO;
    let mut probed_dai_to_usdc_out = U256::ZERO;

    for case in &cases {
        let &(expected_in, expected_out) = stage0_quotes
            .get(&(case.block_number, case.edge_id.to_string()))
            .unwrap_or_else(|| panic!("missing Stage 0 quote for {}", case.label));
        let pinned = fixture.pin_block(case.block_number);
        let cd = compile_subscript_calldata(
            &catalog,
            case.selector,
            case.program_id,
            &case.env,
            expected_in,
        );
        let tin: Address = case.token_in.parse().expect("tin");
        let tout: Address = case.token_out.parse().expect("tout");

        let quote = vm
            .quote_single_leg_botvm(
                &pinned,
                executor,
                None,
                tin,
                tout,
                expected_in,
                &cd,
                None,
                &clock,
            )
            .unwrap_or_else(|e| panic!("probe failed on {}: {e}", case.label));

        assert_eq!(
            quote.amount_in, expected_in,
            "{}: amountIn mismatch",
            case.label
        );
        assert_eq!(
            quote.amount_out,
            Some(expected_out),
            "{}: amountOut MUST match Stage 0 delta-*.bin to STRICT 0 wei! (got={:?}, expected={expected_out}, exec_fact={:?})",
            case.label,
            quote.amount_out,
            quote.exec_fact
        );
        assert_eq!(
            quote.amount_spent,
            Some(expected_in),
            "{}: full input must be spent (not partial fill)",
            case.label
        );
        assert!(
            !is_partial_fill_quote_u256(Some(quote.amount_in), quote.amount_spent),
            "{}: full fill must pass <99% partial-fill filter",
            case.label
        );
        if case.block_number == 26_708_684 && case.edge_id == EDGE_UNIV3_USDC_WETH {
            probed_usdc_to_weth_in = expected_in;
            probed_usdc_to_weth_out = expected_out;
        }
        if case.block_number == 26_708_689 && case.edge_id == EDGE_CURVE_3POOL_DAI_USDC {
            probed_dai_to_usdc_in = expected_in;
            probed_dai_to_usdc_out = expected_out;
        }
        exact_0_wei_probes += 1;
    }
    assert_eq!(exact_0_wei_probes, 15);

    // 2. Verify `<99%` partial-fill rejection 1:1, exact rational `tokenToWethRatios` `(num, den)`
    //    1:1 (1-hop, 2-hop multi-hop product, and canonical native ETH 1:1), and `disabledEdgeIds`
    //    1:1 through `L0PricingEngine`!
    assert!(is_partial_fill_quote_u256(Some(U256::from(10_000u64)), Some(U256::from(9_899u64))));
    assert!(!is_partial_fill_quote_u256(Some(U256::from(10_000u64)), Some(U256::from(9_900u64))));
    assert!(!is_partial_fill_quote_u256(Some(U256::from(100u64)), Some(U256::from(99u64))));
    assert!(!is_partial_fill_quote_u256(Some(U256::from(50u64)), Some(U256::from(49u64)))); // 1-wei tolerance!
    assert!(is_partial_fill_quote_u256(Some(U256::from(50u64)), Some(U256::from(48u64))));

    let dai: Address = DAI.parse().expect("dai");
    let pool_partial = Address::from([0x11; 20]);
    let pool_disabled = Address::from([0x22; 20]);
    let pool_eth_wrap = Address::from([0x33; 20]);
    let pool_v3_usdc: Address = POOL_UNIV3_USDC_WETH.parse().expect("v3 usdc");
    let pool_curve: Address = CURVE_3POOL.parse().expect("curve");

    let edges = vec![
        make_topology_edge(EDGE_UNIV3_USDC_WETH, pool_v3_usdc, usdc, weth, "v3-usdc-weth"),
        make_topology_edge(EDGE_CURVE_3POOL_DAI_USDC, pool_curve, dai, usdc, "curve-dai-usdc"),
        make_topology_edge("edge-native-eth-wrap", pool_eth_wrap, Address::ZERO, weth, "eth-weth"),
        make_topology_edge("edge-partial-fill", pool_partial, aave, weth, "partial"),
        make_topology_edge("edge-disabled-for-run", pool_disabled, usdt, weth, "disabled"),
    ];
    let topo = StaticTopology::build(1, "stage2a-l1", B256::ZERO, edges);
    let hdr_start = fixture.block_header(26_708_683).expect("hdr 26708683");
    let hdr_next = fixture.block_header(26_708_684).expect("hdr 26708684");
    let init_snap = initial_snapshot_for(Arc::clone(&topo), &hdr_start, BTreeMap::new());
    let mut engine = L0PricingEngine::new(
        L0PricingConfig {
            overlay_publish_mode: OverlayPublishMode::FullActiveTable,
            offload_to_bulk_pool: true,
            ..Default::default()
        },
        EXPECTED_STAGE0_CONTINUATION_IDENTITY.to_string(),
        B256::repeat_byte(0xAA),
        init_snap,
        BTreeMap::new(),
    );

    struct PartialAndExactQuoter {
        usdc_weth_out: U256,
        dai_usdc_out: U256,
    }
    impl L0EdgeQuoter for PartialAndExactQuoter {
        fn probe_edge(
            &self,
            req: &EdgeProbeRequest,
            _clock: &dyn RuntimeClock,
        ) -> Result<EdgeProbeResult, String> {
            if req.edge_id == EDGE_UNIV3_USDC_WETH {
                Ok(EdgeProbeResult {
                    amount_in_raw: req.amount_in_raw,
                    amount_out_raw: Some(self.usdc_weth_out),
                    amount_spent_raw: Some(req.amount_in_raw),
                    evm_revert_observed: false,
                    unsupported: false,
                    disable_for_run: false,
                    gas_used: 0,
                })
            } else if req.edge_id == EDGE_CURVE_3POOL_DAI_USDC {
                Ok(EdgeProbeResult {
                    amount_in_raw: req.amount_in_raw,
                    amount_out_raw: Some(self.dai_usdc_out),
                    amount_spent_raw: Some(req.amount_in_raw),
                    evm_revert_observed: false,
                    unsupported: false,
                    disable_for_run: false,
                    gas_used: 0,
                })
            } else if req.edge_id == "edge-native-eth-wrap" {
                Ok(EdgeProbeResult {
                    amount_in_raw: req.amount_in_raw,
                    amount_out_raw: Some(req.amount_in_raw),
                    amount_spent_raw: Some(req.amount_in_raw),
                    evm_revert_observed: false,
                    unsupported: false,
                    disable_for_run: false,
                    gas_used: 0,
                })
            } else if req.edge_id == "edge-partial-fill" {
                // Only 98% spent -> MUST be rejected by <99% partial-fill filter!
                Ok(EdgeProbeResult {
                    amount_in_raw: req.amount_in_raw,
                    amount_out_raw: Some(U256::from(30_000_000u64)),
                    amount_spent_raw: Some(req.amount_in_raw * U256::from(98u64) / U256::from(100u64)),
                    evm_revert_observed: false,
                    unsupported: false,
                    disable_for_run: false,
                    gas_used: 0,
                })
            } else {
                Ok(EdgeProbeResult {
                    amount_in_raw: req.amount_in_raw,
                    amount_out_raw: None,
                    amount_spent_raw: None,
                    evm_revert_observed: true,
                    unsupported: false,
                    disable_for_run: true,
                    gas_used: 0,
                })
            }
        }
    }

    let mut touch = BlockTouchSet::default();
    touch.direct_pools.insert(pool_v3_usdc);
    touch.direct_pools.insert(pool_curve);
    touch.direct_pools.insert(pool_eth_wrap);
    touch.direct_pools.insert(pool_partial);
    touch.direct_pools.insert(pool_disabled);
    let mut disabled = BTreeSet::new();
    disabled.insert("edge-disabled-for-run".to_string());
    let mut amt_overrides = BTreeMap::new();
    amt_overrides.insert(EDGE_UNIV3_USDC_WETH.to_string(), probed_usdc_to_weth_in);
    amt_overrides.insert(EDGE_CURVE_3POOL_DAI_USDC.to_string(), probed_dai_to_usdc_in);
    // Synthetic 5-edge topology has no WETH->AAVE leg, so explicitly seed AAVE input override
    // under U1 (which forbids passing raw WETH integers to unvalued non-WETH tokens).
    amt_overrides.insert(
        "edge-partial-fill".to_string(),
        U256::from(mev_core::pricing::DEFAULT_EFFECTIVE_WETH_INPUT_WEI),
    );

    let (out, snap) = engine
        .apply_block_update(
            &BlockPricingInput {
                header: hdr_next,
                next_base_fee_wei: 1_000_000_000,
                touch_set: touch,
                force_refresh_keys: vec![],
                disabled_edge_ids: disabled,
                amount_in_overrides: amt_overrides,
            },
            &PartialAndExactQuoter {
                usdc_weth_out: probed_usdc_to_weth_out,
                dai_usdc_out: probed_dai_to_usdc_out,
            },
            &clock,
        )
        .expect("apply_block_update");

    assert_eq!(out.repriced_edge_count, 4, "4 non-disabled dirty edges probed (disabled edge skipped)");
    assert_eq!(snap.quote_overlay.quotes.len(), 3, "only USDC->WETH, DAI->USDC, ETH->WETH survive <99% partial-fill filter");
    assert!(snap.quote_overlay.quotes.contains_key(EDGE_UNIV3_USDC_WETH));
    assert!(snap.quote_overlay.quotes.contains_key(EDGE_CURVE_3POOL_DAI_USDC));
    assert!(snap.quote_overlay.quotes.contains_key("edge-native-eth-wrap"));
    assert!(!snap.quote_overlay.quotes.contains_key("edge-partial-fill"));
    assert_eq!(
        engine.row("edge-partial-fill").expect("partial row").status,
        EffectiveMidStatus::QuoteFailed
    );
    assert!(!snap.quote_overlay.quotes.contains_key("edge-disabled-for-run"));
    assert_eq!(
        engine.row("edge-disabled-for-run").expect("disabled row").status,
        EffectiveMidStatus::DisabledForRun
    );
    assert!(snap.quote_overlay.disabled_edge_ids.contains("edge-disabled-for-run"));

    // Assert exact rational `tokenToWethRatios` `(num, den)` 1:1:
    // - WETH = (1, 1)
    // - native ETH (Address::ZERO) = (1, 1) when graph touches native ETH
    // - 1-hop USDC -> WETH = (probed_usdc_to_weth_out, probed_usdc_to_weth_in)
    // - 2-hop DAI -> USDC -> WETH = exact rational product!
    let ratios = &snap.quote_overlay.token_to_weth_ratios;
    assert_eq!(ratios.get(&weth), Some(&TokenMarkRate::one()));
    assert_eq!(ratios.get(&Address::ZERO), Some(&TokenMarkRate::one()));
    assert_eq!(
        ratios.get(&usdc),
        TokenMarkRate::from_u256(probed_usdc_to_weth_out, probed_usdc_to_weth_in).as_ref(),
        "1-hop USDC tokenToWethRatio must equal exact rational (amountOut, amountIn)"
    );
    let (dai_num, dai_den) = ratios[&dai].as_u256_pair().expect("dai u256 pair");
    let expected_dai_num = probed_dai_to_usdc_out * probed_usdc_to_weth_out;
    let expected_dai_den = probed_dai_to_usdc_in * probed_usdc_to_weth_in;
    assert_eq!(
        dai_num * expected_dai_den,
        dai_den * expected_dai_num,
        "2-hop DAI->USDC->WETH tokenToWethRatio must equal exact rational product"
    );
    // AAVE had only partial-fill edge & USDT had only disabled edge -> NEITHER may appear in ratios!
    assert!(!ratios.contains_key(&aave));
    assert!(!ratios.contains_key(&usdt));

    // Cross-check standalone `token_to_weth_u256_ratios` direct parity:
    assert_eq!(
        token_to_weth_u256_ratios(&[], &BTreeMap::new(), weth).get(&weth),
        Some(&(U256::from(1u64), U256::from(1u64)))
    );

    // 3. Verify second offline SQLite fixture (`recent-100b-logs-fixture`, 0 CU):
    let recent_fixture = OfflineSqliteStateFixture::open_readonly(RECENT_100B_SQLITE)
        .expect("open recent-100b sqlite fixture");
    assert_eq!(recent_fixture.base_block(), 26_711_799);
    let recent_hdr_base = recent_fixture
        .block_header(26_711_799)
        .expect("header 26711799");
    let recent_hdr_mid = recent_fixture
        .block_header(26_711_850)
        .expect("header 26711850");
    assert_ne!(recent_hdr_base.hash, recent_hdr_mid.hash);
    let recent_pin = recent_fixture.pin_block(26_711_850);
    assert!(recent_pin.read_account(weth).expect("read WETH").is_some());

    // 4. Verify R-29 thread discipline (`LiveMdbxStateBackend`):
    let mem_state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::production_strict()));
    let live_mdbx = LiveMdbxStateBackend::new(mem_state_db, 26_708_684, B256::repeat_byte(0x11));
    // Calling from a simulated Tokio runtime worker thread MUST fail closed!
    let tokio_check = std::thread::Builder::new()
        .name("tokio-runtime-worker".to_string())
        .spawn({
            let be = live_mdbx.clone();
            move || be.assert_thread_allowed()
        })
        .expect("spawn tokio-named thread")
        .join()
        .expect("join thread");
    assert!(
        matches!(tokio_check, Err(PricingStateError::ThreadDisciplineViolation(_))),
        "R-29 violation: tokio-runtime-worker thread MUST be rejected from MDBX RO access, got {tokio_check:?}"
    );
    // Calling inside `shared_bulk_pool()` and `shared_hot_pool()` MUST pass!
    live_mdbx
        .run_on_bulk_pool(|_| Ok(()))
        .expect("BULK_POOL must be permitted for MDBX RO access");
    live_mdbx
        .run_on_hot_pool(|_| Ok(()))
        .expect("HOT_POOL must be permitted for MDBX RO access");

    // 5. Verify RPC utilities (`execution-error-classifier`, `gzip-json-rpc` 25x guard, `AlchemyRpcMeter` 0 CU loopback):
    assert_eq!(
        classify_rpc_error(&RpcErrorInfo {
            code: Some(-32000),
            message: "EVM error: OutOfGas".to_string(),
            ..Default::default()
        }),
        RpcErrorCategory::EvmRevert
    );
    assert_eq!(
        classify_rpc_error(&RpcErrorInfo {
            message: "HTTP 429 compute units per second limit exceeded".to_string(),
            http_status: Some(429),
            has_cause: true,
            ..Default::default()
        }),
        RpcErrorCategory::Quota
    );
    // Loopback URLs skip gzip:
    let big_json = format!(r#"{{"jsonrpc":"2.0","id":1,"data":"{}"}}"#, "a".repeat(2048));
    let loopback_prep =
        prepare_gzip_json_rpc_body("http://127.0.0.1:8545", &big_json, &GzipRpcConfig::default())
            .expect("loopback prep");
    assert!(!loopback_prep.compressed);
    // Highly repetitive zero-padded payload > 25x ratio skips gzip (Alchemy zip-bomb guard!):
    let zero_padded = format!(r#"{{"data":"0x{}"}}"#, "0".repeat(32_768));
    let zipbomb_prep = prepare_gzip_json_rpc_body(
        "https://eth-mainnet.g.alchemy.com/v2/test",
        &zero_padded,
        &GzipRpcConfig::default(),
    )
    .expect("zipbomb prep");
    assert!(
        !zipbomb_prep.compressed,
        "payload exceeding 25x compression ratio must skip gzip"
    );
    // AlchemyRpcMeter records 0 CU for local Reth loopback and exact CU for external endpoints:
    let meter = AlchemyRpcMeter::new(false);
    meter.record_http_methods(&["eth_call", "eth_getLogs"], Some("http://127.0.0.1:8545"));
    assert_eq!(meter.snapshot().cu, 0);
    meter.record_http_methods(
        &["eth_call", "eth_getLogs"],
        Some("https://eth-mainnet.g.alchemy.com/v2/demo"),
    );
    meter.record_ws_event(
        AlchemyWsEventKind::EthSubscribe,
        Some("https://eth-mainnet.g.alchemy.com/v2/demo"),
    );
    assert_eq!(meter.snapshot().cu, 26 + 60 + 10);

    eprintln!(
        "[Stage 2A.2 PASS] {exact_0_wei_probes}/15 real Stage 0 probes STRICT 0-wei exact across \
         UniV2/UniV3/UniV4/Curve/ERC-4626, <99% partial-fill 1:1, exact rational tokenToWethRatios 1:1, \
         disabledEdgeIds 1:1, dual SQLite fixtures verified, R-29 thread guard PASS, 0 Alchemy CU"
    );
}

// ─── Stage 2A.3 & R-25: Real Two-Block H -> H+1 Force-Refresh + 2,048 Cap + Reorg ──

#[test]
fn stage2a_3_r25_two_block_force_refresh_cap_2048_and_same_height_reorg() {
    let fixture = OfflineSqliteStateFixture::open_readonly(PACKAGE_B_SQLITE)
        .expect("open package-b sqlite fixture");
    let catalog = SelectorNativeCatalog::load_from_dir(selector_native_dir())
        .expect("load 177 families");
    let executor: Address = BOTVM_EXECUTOR.parse().expect("executor");
    let weth: Address = WETH.parse().expect("weth");
    let aave: Address = AAVE.parse().expect("aave");
    let v4_mgr: Address = V4_POOL_MANAGER.parse().expect("v4 manager");
    let clock = VirtualClock::new(1_798_218_000_000);

    let block_h: u64 = 26_708_708;
    let block_h1: u64 = 26_708_709;
    let (expected_in, expected_out_h) = load_stage0_delta_quote(block_h, EDGE_UNIV4_WETH_AAVE);
    let (expected_in_h1, expected_out_h1) = load_stage0_delta_quote(block_h1, EDGE_UNIV4_WETH_AAVE);
    assert_eq!(expected_in, expected_in_h1);
    assert_ne!(
        expected_out_h, expected_out_h1,
        "UniV4 edge must genuinely change price between H=26708708 and H+1=26708709"
    );

    let hdr_h_prev = fixture.block_header(block_h - 1).expect("hdr H-1");
    let hdr_h = fixture.block_header(block_h).expect("hdr H");
    let hdr_h1_a = fixture.block_header(block_h1).expect("hdr H+1");

    let topo = StaticTopology::build(
        1,
        "stage2a-r25-l1",
        B256::ZERO,
        vec![make_topology_edge(
            EDGE_UNIV4_WETH_AAVE,
            v4_mgr,
            weth,
            aave,
            &format!("{V4_POOL_MANAGER}:{UNIV4_POOL_ID_AAVE_WETH}"),
        )],
    );
    let initial_touched_fp = keccak256(b"persisted-l0-touched-v1-immutable");
    let init_snap = initial_snapshot_for(Arc::clone(&topo), &hdr_h_prev, BTreeMap::new());
    let shared_cache = Arc::new(PoolStateCache::new(hdr_h_prev.hash, 16_384));

    let v4_calldata = Arc::new(compile_subscript_calldata(
        &catalog,
        "0x48c89491",
        Some("v4-unlock"),
        &build_univ4_aave_weth_env(),
        expected_in,
    ));

    let mut engine = L0PricingEngine::new(
        L0PricingConfig {
            reference_weth_input: expected_in,
            overlay_publish_mode: OverlayPublishMode::FullActiveTable,
            offload_to_bulk_pool: true,
            ..Default::default()
        },
        EXPECTED_STAGE0_CONTINUATION_IDENTITY.to_string(),
        initial_touched_fp,
        init_snap,
        BTreeMap::new(),
    );

    // Block H (26708708): price UniV4 0x48c89491 edge via real OfflineSqliteStateBackend + REVM!
    let quoter_h = RevmSingleLegQuoter {
        provider: fixture.pin_block(block_h),
        executor_vm: PinnedRevmExecutor::new(Arc::clone(&shared_cache)),
        executor,
        caller: None,
        gas_limit: None,
        build_calldata: {
            let cd = Arc::clone(&v4_calldata);
            move |_req: &EdgeProbeRequest| Ok((*cd).clone())
        },
    };
    let mut touch_h = BlockTouchSet::default();
    touch_h.direct_public_legs.insert(EDGE_UNIV4_WETH_AAVE.to_string());
    let (out_h, snap_h) = engine
        .apply_block_update(
            &BlockPricingInput {
                header: hdr_h.clone(),
                next_base_fee_wei: hdr_h.base_fee_per_gas_wei,
                touch_set: touch_h,
                force_refresh_keys: vec![],
                disabled_edge_ids: BTreeSet::new(),
                amount_in_overrides: BTreeMap::new(),
            },
            &quoter_h,
            &clock,
        )
        .expect("block H pricing");
    assert_eq!(out_h.repriced_edge_count, 1);
    assert_eq!(
        snap_h
            .quote_overlay
            .quotes
            .get(EDGE_UNIV4_WETH_AAVE)
            .expect("quoted edge at H")
            .amount_out_raw,
        expected_out_h
    );

    // Control check: prove that with ZERO matching L0 logs and NO force_refresh_keys at H+1,
    // `collect_dirty_edges` produces an EMPTY set (so block H+1 genuinely would NOT re-probe!).
    let empty_fr = resolve_dynamic_force_refresh_inputs(&[], &topo, None, MAX_DYNAMIC_FORCE_REFRESH_EDGE_IDS);
    assert!(
        engine
            .collect_dirty_edges(&BlockTouchSet::default(), &empty_fr)
            .is_empty(),
        "zero-log block H+1 without force_refresh_keys must have 0 dirty edges"
    );

    // Build 2,501 unique force_refresh_keys (real UniV4 edge first + 2,500 extra keys) to prove
    // exact 2,048 hard-cap enforcement!
    let mut raw_force_keys = Vec::with_capacity(2_501);
    raw_force_keys.push(EDGE_UNIV4_WETH_AAVE.to_string());
    for i in 0..2_500usize {
        raw_force_keys.push(format!("synthetic-self-heal-edge-{i:04}"));
    }
    let cap_check = resolve_dynamic_force_refresh_inputs(
        &raw_force_keys,
        &topo,
        None,
        5_000, // Even if caller passes cap > 2,048, hard cap 2,048 is enforced!
    );
    assert_eq!(cap_check.edge_ids.len(), SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP);
    assert_eq!(cap_check.edge_ids.len(), 2_048);
    assert_eq!(cap_check.capped_out_count, 453);

    // Block H+1 (26708709, Hash-A): ZERO matching L0 logs + dynamic `force_refresh_keys`!
    let quoter_h1_a = RevmSingleLegQuoter {
        provider: fixture.pin_block(block_h1),
        executor_vm: PinnedRevmExecutor::new(Arc::clone(&shared_cache)),
        executor,
        caller: None,
        gas_limit: None,
        build_calldata: {
            let cd = Arc::clone(&v4_calldata);
            move |_req: &EdgeProbeRequest| Ok((*cd).clone())
        },
    };
    let (out_h1_a, snap_h1_a) = engine
        .apply_block_update(
            &BlockPricingInput {
                header: hdr_h1_a.clone(),
                next_base_fee_wei: hdr_h1_a.base_fee_per_gas_wei,
                touch_set: BlockTouchSet::default(), // ZERO matching L0 logs!
                force_refresh_keys: raw_force_keys,
                disabled_edge_ids: BTreeSet::new(),
                amount_in_overrides: BTreeMap::new(),
            },
            &quoter_h1_a,
            &clock,
        )
        .expect("block H+1 force-refresh pricing");

    // R-25 Assertion ①: block H+1 genuinely re-probed & updated `amountOut` in L0 `QuoteOverlay` (0 wei exact)!
    assert_eq!(out_h1_a.repriced_edge_count, 1);
    assert_eq!(out_h1_a.force_refreshed_edge_ids.len(), 2_048);
    assert!(out_h1_a.force_refreshed_edge_ids.contains(EDGE_UNIV4_WETH_AAVE));
    let quote_h1_a = snap_h1_a
        .quote_overlay
        .quotes
        .get(EDGE_UNIV4_WETH_AAVE)
        .expect("UniV4 edge in H+1 overlay");
    assert_eq!(quote_h1_a.amount_out_raw, expected_out_h1);
    assert_ne!(quote_h1_a.amount_out_raw, expected_out_h);

    // R-25 Assertion ②: `continuationIdentity` SHA-256 and persisted L0 `touched` 100% UNCONTAMINATED!
    assert!(out_h1_a.continuation_identity_unchanged);
    assert_eq!(
        engine.continuation_identity(),
        EXPECTED_STAGE0_CONTINUATION_IDENTITY
    );
    assert_eq!(engine.persisted_touched_fingerprint(), initial_touched_fp);
    assert!(Arc::ptr_eq(&snap_h.static_topology, &snap_h1_a.static_topology));

    // R-25 Assertion ③: Same-height Reorg (`H+1` `Hash-A -> Hash-B`) cleanly rolls back Hash-A
    // and recomputes on Hash-B's divergent storage state via `OverlayStateDb`!
    let hash_b = keccak256(b"reorg-branch-b-block-26708709");
    assert_ne!(hash_b, hdr_h1_a.hash);
    let mut hdr_h1_b = hdr_h1_a.clone();
    hdr_h1_b.hash = hash_b;

    // Construct divergent Branch-B state at block 26708709 by overlaying every storage slot
    // mutated in block 26708709 (across PoolManager AND external hook/oracle contracts!) back to
    // its pre-26708709 (block 26708708) value!
    let base_h1 = fixture.pin_block(block_h1);
    let base_h = fixture.pin_block(block_h);
    let mut reorg_overlay: OverlayStateDb<OfflineSqliteStateBackend> =
        OverlayStateDb::new(base_h1).with_header_override(hdr_h1_b.clone());
    let deltas_h1 = fixture
        .storage_deltas_at_block(block_h1)
        .expect("deltas at 26708709");
    let mut reverted_slots = 0usize;
    for (addr, slot_b256, _new_val) in deltas_h1 {
        let slot_u256 = U256::from_be_bytes(slot_b256.0);
        let old_val = base_h.read_storage(addr, slot_u256).expect("read H slot");
        reorg_overlay.set_storage(addr, slot_u256, old_val);
        reverted_slots += 1;
    }
    assert!(reverted_slots > 0, "expected real storage deltas at 26708709");

    let quoter_h1_b = RevmSingleLegQuoter {
        provider: reorg_overlay,
        executor_vm: PinnedRevmExecutor::new(Arc::clone(&shared_cache)),
        executor,
        caller: None,
        gas_limit: None,
        build_calldata: {
            let cd = Arc::clone(&v4_calldata);
            move |_req: &EdgeProbeRequest| Ok((*cd).clone())
        },
    };
    let (out_h1_b, snap_h1_b) = engine
        .apply_block_update(
            &BlockPricingInput {
                header: hdr_h1_b,
                next_base_fee_wei: hdr_h1_a.base_fee_per_gas_wei,
                touch_set: BlockTouchSet::default(), // Reorg auto-invalidates orphaned Hash-A dirty edges!
                force_refresh_keys: vec![],
                disabled_edge_ids: BTreeSet::new(),
                amount_in_overrides: BTreeMap::new(),
            },
            &quoter_h1_b,
            &clock,
        )
        .expect("same-height reorg Hash-A -> Hash-B");

    assert_eq!(snap_h1_b.block_number, block_h1);
    assert_eq!(snap_h1_b.block_hash, hash_b);
    assert!(snap_h1_b.execution_epoch > snap_h1_a.execution_epoch);
    assert!(snap_h1_b.graph_generation > snap_h1_a.graph_generation);
    assert_eq!(out_h1_b.repriced_edge_count, 1);
    assert!(out_h1_b.continuation_identity_unchanged);
    assert!(Arc::ptr_eq(&snap_h.static_topology, &snap_h1_b.static_topology));

    let quote_h1_b = snap_h1_b
        .quote_overlay
        .quotes
        .get(EDGE_UNIV4_WETH_AAVE)
        .expect("UniV4 edge recomputed on Hash-B");
    assert_eq!(
        quote_h1_b.amount_out_raw, expected_out_h,
        "Reorg Branch-B (reverted UniV4 slots) MUST cleanly roll back Hash-A ({expected_out_h1}) \
         and recompute exact Branch-B quote ({expected_out_h})!"
    );
    assert_ne!(quote_h1_b.amount_out_raw, quote_h1_a.amount_out_raw);

    eprintln!(
        "[Stage 2A.3 & R-25 PASS] real UniV4 0x48c89491 two-block {block_h}->{block_h1} \
         zero-log force-refresh: H={expected_out_h} -> H+1(Hash-A)={expected_out_h1} (0-wei exact!), \
         cap=2048/2501 (capped_out={}), continuation_identity_unchanged=true, \
         reorg Hash-A->Hash-B rolled back & recomputed={} ({reverted_slots} block-26708709 slots reverted)",
        cap_check.capped_out_count,
        quote_h1_b.amount_out_raw,
    );
}

// ─── Stage 2A.4: Zero-Copy Cutover Performance (< 20 ms on 178,495-edge Topology w/ 95,581 Active Rows) ──

#[test]
fn stage2a_4_zero_copy_static_topology_and_cutover_under_20ms() {
    use mev_core::pricing::{
        DEFAULT_EFFECTIVE_WETH_INPUT_WEI, RateEdgeSpec, RawTokenRate, u256_to_bigint,
    };
    const EDGE_COUNT: usize = 178_495;
    const ACTIVE_QUOTED_ROWS: usize = 95_581;
    const NUM_TOKENS: usize = 500;

    let weth: Address = WETH.parse().expect("weth");
    let usdc: Address = USDC.parse().expect("usdc");
    let usdt: Address = USDT.parse().expect("usdt");
    let native_eth: Address = Address::ZERO;
    let clock = VirtualClock::new(1_798_219_000_000);

    // Realistic 500-token universe (WETH, USDC, USDT, native ETH + 496 alt tokens) so both
    // 1-hop (`token -> WETH`) and 2-hop (`alt -> USDC -> WETH`) Bellman-Ford paths execute.
    let mut tokens = Vec::with_capacity(NUM_TOKENS);
    tokens.push(weth);
    tokens.push(usdc);
    tokens.push(usdt);
    tokens.push(native_eth);
    for t in 4..NUM_TOKENS {
        let mut tb = [0u8; 20];
        tb[0] = 0xab;
        tb[12..20].copy_from_slice(&(t as u64).to_be_bytes());
        tokens.push(Address::from(tb));
    }

    let mut edges = Vec::with_capacity(EDGE_COUNT);
    for i in 0..EDGE_COUNT {
        let mut pool_bytes = [0u8; 20];
        pool_bytes[12..20].copy_from_slice(&(i as u64 + 1).to_be_bytes());
        let (token_in, token_out) = if i % 4 == 0 {
            // Direct 1-hop -> WETH
            let tok = tokens[1 + (i % (NUM_TOKENS - 1))];
            (tok, weth)
        } else if i % 4 == 1 {
            // 2-hop -> USDC
            let tok = tokens[3 + (i % (NUM_TOKENS - 3))];
            (tok, usdc)
        } else if i % 4 == 2 {
            // 2-hop -> USDT
            let tok = tokens[3 + (i % (NUM_TOKENS - 3))];
            (tok, usdt)
        } else {
            // Reverse WETH -> token
            let tok = tokens[1 + (i % (NUM_TOKENS - 1))];
            (weth, tok)
        };
        edges.push(StaticEdgeRecord {
            edge_id: format!("edge-{i:06}"),
            instance_key: format!("inst-{i:06}"),
            pool_address: Address::from(pool_bytes),
            token_in,
            token_out,
            state_resource_key: format!("pool-{i:06}"),
            conflict_resources: vec![format!("pool-{i:06}")],
            is_standby: false,
            is_protocol: false,
            conversion: true,
            leaves_standing_position: false,
            slot_kind: "swap".into(),
            protocol_action: None,
            edge_kind: "swap".into(),
        });
    }
    let topology = StaticTopology::build(1, "stage2a-perf-l1", B256::ZERO, edges);
    assert_eq!(topology.edges.len(), EDGE_COUNT);

    // Pre-populate 95,581 realistic active quoted rows (matching Stage 0's 95,581 active edges!)
    // so cutover & reorg rollback genuinely run over a full 95.6k-row pricing table.
    let mut initial_quotes = BTreeMap::new();
    let base_in = U256::from(DEFAULT_EFFECTIVE_WETH_INPUT_WEI);
    for (i, edge) in topology.edges.iter().enumerate().take(ACTIVE_QUOTED_ROWS) {
        let out = U256::from(10_000_000_000_000_000u64 + ((i as u64 % 997) * 1_000_000_000_000u64));
        initial_quotes.insert(
            edge.edge_id.clone(),
            EdgeQuoteEntry {
                amount_in_raw: base_in,
                amount_out_raw: out,
            },
        );
    }
    assert_eq!(initial_quotes.len(), ACTIVE_QUOTED_ROWS);

    let base_hdr = BlockHeaderSummary {
        number: 26_708_683,
        hash: B256::repeat_byte(0x01),
        parent_hash: B256::repeat_byte(0x00),
        timestamp_sec: 1_798_217_555,
        base_fee_per_gas_wei: 1_000_000_000,
        gas_limit: 30_000_000,
        gas_used: 15_000_000,
        slot: None,
    };
    let init_snap = initial_snapshot_for(Arc::clone(&topology), &base_hdr, initial_quotes);
    let mut engine = L0PricingEngine::new(
        L0PricingConfig {
            overlay_publish_mode: OverlayPublishMode::IncrementalDelta,
            offload_to_bulk_pool: false,
            ..Default::default()
        },
        EXPECTED_STAGE0_CONTINUATION_IDENTITY.to_string(),
        B256::repeat_byte(0x55),
        init_snap,
        BTreeMap::new(),
    );
    // Compute initial ratios over all 95,581 rows once before cutover loop.
    let initial_ratios = engine.recompute_token_to_weth_ratios();
    assert!(
        initial_ratios.len() >= NUM_TOKENS,
        "expected all {NUM_TOKENS} tokens priced against WETH, got {}",
        initial_ratios.len()
    );

    struct FastDeterministicQuoter {
        drop_rate_factor: u64,
    }
    impl L0EdgeQuoter for FastDeterministicQuoter {
        fn probe_edge(
            &self,
            req: &EdgeProbeRequest,
            _clock: &dyn RuntimeClock,
        ) -> Result<EdgeProbeResult, String> {
            Ok(EdgeProbeResult {
                amount_in_raw: req.amount_in_raw,
                amount_out_raw: Some(U256::from(
                    self.drop_rate_factor * 1_000_000_000_000_000u64
                        + ((req.block_number & 0xff) * 1_000_000_000_000u64),
                )),
                amount_spent_raw: Some(req.amount_in_raw),
                evm_revert_observed: false,
                unsupported: false,
                disable_for_run: false,
                gas_used: 0,
            })
        }
    }

    let quoter_normal = FastDeterministicQuoter {
        drop_rate_factor: 12,
    };
    let quoter_reorg = FastDeterministicQuoter {
        drop_rate_factor: 9,
    };

    let mut prev_snap = engine.current_snapshot();
    let mut max_cutover_ms = 0.0_f64;
    let mut pre_step10_edge_quote: Option<U256> = None;
    let mut pre_step10_ratios: Option<BTreeMap<Address, (U256, U256)>> = None;
    let step10_probe_edge_id = topology.edges[10 * 250].edge_id.clone();

    for step in 1..=10u64 {
        if step == 10 {
            pre_step10_edge_quote = engine
                .row(&step10_probe_edge_id)
                .and_then(|r| r.amount_out);
            pre_step10_ratios = Some(engine.token_to_weth_ratios().clone());
        }
        let mut touch = BlockTouchSet::default();
        // Touch 250 real direct pools + 5 passive state keys per block on the 178,495-edge topology.
        let offset = (step as usize) * 250;
        for edge in topology.edges.iter().skip(offset).take(250) {
            touch.direct_pools.insert(edge.pool_address);
        }
        for k in 0..5 {
            touch
                .passive_state_resource_keys
                .insert(format!("pool-{:06}", offset + k));
        }
        let next_hdr = BlockHeaderSummary {
            number: base_hdr.number + step,
            hash: B256::repeat_byte((step + 1) as u8),
            parent_hash: prev_snap.block_hash,
            timestamp_sec: base_hdr.timestamp_sec + step * 12,
            base_fee_per_gas_wei: 1_000_000_000,
            gas_limit: 30_000_000,
            gas_used: 15_000_000,
            slot: None,
        };

        let started = Instant::now();
        let (outcome, next_snap) = engine
            .apply_block_update(
                &BlockPricingInput {
                    header: next_hdr,
                    next_base_fee_wei: 1_000_000_000,
                    touch_set: touch,
                    force_refresh_keys: vec![],
                    disabled_edge_ids: BTreeSet::new(),
                    amount_in_overrides: BTreeMap::new(),
                },
                &quoter_normal,
                &clock,
            )
            .expect("incremental block cutover");
        let elapsed_ms = started.elapsed().as_secs_f64() * 1_000.0;
        if elapsed_ms > max_cutover_ms {
            max_cutover_ms = elapsed_ms;
        }

        assert_eq!(outcome.repriced_edge_count, 250);
        assert!(outcome.continuation_identity_unchanged);
        // P0-01: QuoteOverlay.quotes MUST be logically complete even under IncrementalDelta,
        // while structurally sharing untouched copy-on-write shards!
        assert_eq!(
            next_snap.quote_overlay.quotes.len(),
            ACTIVE_QUOTED_ROWS,
            "P0-01: published IncrementalDelta overlay MUST retain all 95,581 active quotes"
        );
        assert_eq!(next_snap.quote_overlay.changed_edge_ids.len(), 250);
        assert!(
            prev_snap
                .quote_overlay
                .quotes
                .shared_shard_count(&next_snap.quote_overlay.quotes)
                > 0,
            "P0-01: untouched shards must be structurally shared across blocks"
        );
        assert!(
            Arc::ptr_eq(&prev_snap.static_topology, &next_snap.static_topology),
            "R-28 violation: Arc<StaticTopology> pointer identity MUST be preserved across cutover!"
        );
        assert!(
            !Arc::ptr_eq(&prev_snap.quote_overlay, &next_snap.quote_overlay),
            "QuoteOverlay must be atomically swapped per block"
        );
        assert!(
            Arc::ptr_eq(&next_snap, &engine.current_snapshot()),
            "ArcSwap store must publish the exact new BlockSnapshot"
        );
        assert!(
            elapsed_ms < 20.0,
            "Stage 2A.4 perf budget violated on 95,581 active rows: cutover step {step} took {elapsed_ms:.3} ms (>= 20 ms)"
        );
        prev_snap = next_snap;
    }

    // Verify O(dirty) incremental ratio table matches reference full-table `token_to_weth_u256_ratios` 1:1 bit-exact!
    let mut ref_specs = Vec::with_capacity(ACTIVE_QUOTED_ROWS);
    let mut ref_rates = BTreeMap::new();
    for edge in topology.edges.iter().take(ACTIVE_QUOTED_ROWS) {
        if let Some(row) = engine.row(&edge.edge_id) {
            if row.status == EffectiveMidStatus::Quoted
                && !engine.disabled_edge_ids().contains(&edge.edge_id)
            {
                if let (Some(a_in), Some(a_out)) = (row.amount_in, row.amount_out) {
                    if !a_in.is_zero() && !a_out.is_zero() {
                        ref_specs.push(RateEdgeSpec {
                            edge_id: edge.edge_id.clone(),
                            instance_key: row.instance_key.clone(),
                            token_in: format!("{:#x}", row.token_in),
                            token_out: format!("{:#x}", row.token_out),
                            leaves_standing_position: false,
                        });
                        ref_rates.insert(
                            edge.edge_id.clone(),
                            RawTokenRate {
                                num: u256_to_bigint(a_out),
                                den: u256_to_bigint(a_in),
                            },
                        );
                    }
                }
            }
        }
    }
    let ref_ratios = token_to_weth_u256_ratios(&ref_specs, &ref_rates, weth);
    assert_eq!(
        engine.token_to_weth_ratios(),
        &ref_ratios,
        "O(dirty) incremental token_to_weth_ratios MUST match reference token_to_weth_u256_ratios 1:1 bit-exact!"
    );

    // Same-height Reorg on step 10 (Hash-A -> Hash-B) using O(dirty) undo deltas (must stay < 20 ms
    // AND restore orphaned step-10 edges before applying Branch B!).
    let reorg_hdr = BlockHeaderSummary {
        number: base_hdr.number + 10,
        hash: B256::repeat_byte(0xfe),
        parent_hash: B256::repeat_byte(10u8),
        timestamp_sec: base_hdr.timestamp_sec + 10 * 12,
        base_fee_per_gas_wei: 1_000_000_000,
        gas_limit: 30_000_000,
        gas_used: 15_000_000,
        slot: None,
    };
    let reorg_started = Instant::now();
    let (reorg_outcome, reorg_snap) = engine
        .apply_block_update(
            &BlockPricingInput {
                header: reorg_hdr,
                next_base_fee_wei: 1_000_000_000,
                touch_set: BlockTouchSet::default(),
                force_refresh_keys: vec![],
                disabled_edge_ids: BTreeSet::new(),
                amount_in_overrides: BTreeMap::new(),
            },
            &quoter_reorg,
            &clock,
        )
        .expect("reorg block 10 Hash-A -> Hash-B");
    let reorg_ms = reorg_started.elapsed().as_secs_f64() * 1_000.0;
    assert_eq!(reorg_outcome.repriced_edge_count, 250);
    assert!(Arc::ptr_eq(&prev_snap.static_topology, &reorg_snap.static_topology));
    assert!(
        reorg_ms < 20.0,
        "Stage 2A.4 same-height Reorg rollback on 95,581 active rows took {reorg_ms:.3} ms (>= 20 ms)"
    );
    let post_reorg_quote = engine
        .row(&step10_probe_edge_id)
        .and_then(|r| r.amount_out)
        .expect("reorged edge re-quoted");
    assert_ne!(Some(post_reorg_quote), pre_step10_edge_quote);
    assert!(pre_step10_ratios.is_some());

    eprintln!(
        "[Stage 2A.4 PASS] 178,495-edge StaticTopology with {ACTIVE_QUOTED_ROWS} pre-populated active rows \
         ({NUM_TOKENS} tokens): Arc::ptr_eq preserved across 10/10 cutovers + reorg, \
         max cutover = {max_cutover_ms:.3} ms (< 20 ms), reorg rollback = {reorg_ms:.3} ms (< 20 ms), \
         1:1 bit-exact ratio parity verified!"
    );
}

// ─── Stage 2A.5 (P0): MdbxSingleLegQuoter Measures Exact pre_in - post_in & Rejects <99% Partial Fills ──

#[test]
fn stage2a_5_mdbx_single_leg_quoter_rejects_partial_fill_under_99pct() {
    use alloy_primitives::{KECCAK256_EMPTY, keccak256};
    use mev_core::pricing::MdbxSingleLegQuoter;
    use mev_revm::state_db::{
        RethAccount, StateDb, StateDbConfig, decode_compact_bytecode, encode_compact_bytecode,
    };
    use mev_selector_vm::runtime::RevmBlockContext;

    // Minimal ERC-20 bytecode:
    // - `balanceOf(address)` (0x70a08231): returns `SLOAD(holder)`
    // - `setBalance(address,uint256)` (any other selector): `SSTORE(holder, newBal)`
    let erc20_code: Vec<u8> = vec![
        0x60, 0x00, 0x35, 0x60, 0xe0, 0x1c, 0x63, 0x70, 0xa0, 0x82, 0x31, 0x14, 0x60, 0x1a, 0x57,
        0x60, 0x24, 0x35, 0x60, 0x04, 0x35, 0x55, 0x00, 0x00, 0x00, 0x00, 0x5b, 0x60, 0x04, 0x35,
        0x54, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3,
    ];

    // Minimal executor bytecode:
    // Copies calldata[128..264] -> mem[0..136], performs CALL1(target=cd[0], val=cd[32], args=mem[0..cd[96]]),
    // then CALL2(target=cd[64], val=0, args=mem[68..136]), then STOP.
    let exec_code: Vec<u8> = vec![
        0x60, 0x88, 0x60, 0x80, 0x60, 0x00, 0x37, // CALLDATACOPY(0, 128, 136)
        0x60, 0x00, 0x60, 0x00, 0x60, 0x60, 0x35, 0x60, 0x00, 0x60, 0x20, 0x35, 0x60, 0x00, 0x35,
        0x61, 0xff, 0xff, 0xf1, 0x50, // CALL1 + POP
        0x60, 0x00, 0x60, 0x00, 0x60, 0x44, 0x60, 0x44, 0x60, 0x00, 0x60, 0x40, 0x35, 0x61, 0xff,
        0xff, 0xf1, 0x50, 0x00, // CALL2 + POP + STOP
    ];

    let executor: Address = "0x1111111111111111111111111111111111111111"
        .parse()
        .expect("exec");
    let token_in_erc20: Address = "0x2222222222222222222222222222222222222222"
        .parse()
        .expect("tok in");
    let token_out_erc20: Address = "0x3333333333333333333333333333333333333333"
        .parse()
        .expect("tok out");
    let burn_sink: Address = "0x000000000000000000000000000000000000dead"
        .parse()
        .expect("burn");
    let native_zero = Address::ZERO;

    let head_hash = B256::repeat_byte(0xab);
    let block_num = 26_708_683u64;
    let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
    let exec_hash = keccak256(&exec_code);
    let erc20_hash = keccak256(&erc20_code);
    let exec_bc = decode_compact_bytecode(&encode_compact_bytecode(&exec_code)).expect("exec bc");
    let erc20_bc =
        decode_compact_bytecode(&encode_compact_bytecode(&erc20_code)).expect("erc20 bc");
    state_db.seed_verified_block_state(
        block_num,
        head_hash,
        vec![
            (
                executor,
                Some(
                    RethAccount {
                        nonce: 0,
                        balance: U256::ZERO,
                        code_hash: exec_hash,
                    }
                    .to_account_info(),
                ),
            ),
            (
                token_in_erc20,
                Some(
                    RethAccount {
                        nonce: 0,
                        balance: U256::ZERO,
                        code_hash: erc20_hash,
                    }
                    .to_account_info(),
                ),
            ),
            (
                token_out_erc20,
                Some(
                    RethAccount {
                        nonce: 0,
                        balance: U256::ZERO,
                        code_hash: erc20_hash,
                    }
                    .to_account_info(),
                ),
            ),
            (
                burn_sink,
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

    let encode_set_bal = |holder: Address, new_bal: U256| -> [u8; 68] {
        let mut buf = [0u8; 68];
        buf[3] = 0x01;
        buf[16..36].copy_from_slice(holder.as_slice());
        buf[36..68].copy_from_slice(&new_bal.to_be_bytes::<32>());
        buf
    };
    let encode_exec_call =
        |target1: Address, val1: U256, target2: Address, c1_len: u64, c1: [u8; 68], c2: [u8; 68]| {
            let mut cd = vec![0u8; 264];
            cd[12..32].copy_from_slice(target1.as_slice());
            cd[32..64].copy_from_slice(&val1.to_be_bytes::<32>());
            cd[76..96].copy_from_slice(target2.as_slice());
            cd[96..128].copy_from_slice(&U256::from(c1_len).to_be_bytes::<32>());
            cd[128..196].copy_from_slice(&c1);
            cd[196..264].copy_from_slice(&c2);
            cd
        };

    let amount_in = U256::from(1_000_000_000_000_000_000u128); // 1.0 token
    let half_remaining = U256::from(500_000_000_000_000_000u128); // 50% unspent -> 50% partial fill!
    let expected_out = U256::from(2_500_000_000u64);

    let backend = LiveMdbxStateBackend::new(Arc::clone(&state_db), block_num, head_hash);
    let block_ctx = RevmBlockContext {
        number: block_num + 1,
        timestamp: 1_798_217_567,
        basefee: 1_000_000_000,
        gas_limit: 30_000_000,
        coinbase: Address::ZERO,
        prevrandao: B256::ZERO,
        spec_id: RevmBlockContext::mainnet_spec_for_timestamp(1_798_217_567),
    };
    let clock = VirtualClock::new(1_798_217_567_000);

    // 4 edges covering: ERC-20 partial (50%), ERC-20 full (100%), ETH partial (50%), ETH full (100%).
    let edge_erc20_partial = "edge-mdbx-erc20-partial-50pct".to_string();
    let edge_erc20_full = "edge-mdbx-erc20-full-100pct".to_string();
    let edge_eth_partial = "edge-mdbx-eth-partial-50pct".to_string();
    let edge_eth_full = "edge-mdbx-eth-full-100pct".to_string();

    let p1: Address = "0xaaaa000000000000000000000000000000000001".parse().expect("p1");
    let p2: Address = "0xaaaa000000000000000000000000000000000002".parse().expect("p2");
    let p3: Address = "0xaaaa000000000000000000000000000000000003".parse().expect("p3");
    let p4: Address = "0xaaaa000000000000000000000000000000000004".parse().expect("p4");

    let topology = StaticTopology::build(
        1,
        "stage2a5-partial-fill-l1",
        B256::ZERO,
        vec![
            StaticEdgeRecord {
                edge_id: edge_erc20_partial.clone(),
                instance_key: "inst-1".into(),
                pool_address: p1,
                token_in: token_in_erc20,
                token_out: token_out_erc20,
                state_resource_key: "p1".into(),
                conflict_resources: vec!["p1".into()],
                is_standby: false,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".into(),
                protocol_action: None,
                edge_kind: "swap".into(),
            },
            StaticEdgeRecord {
                edge_id: edge_erc20_full.clone(),
                instance_key: "inst-2".into(),
                pool_address: p2,
                token_in: token_in_erc20,
                token_out: token_out_erc20,
                state_resource_key: "p2".into(),
                conflict_resources: vec!["p2".into()],
                is_standby: false,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".into(),
                protocol_action: None,
                edge_kind: "swap".into(),
            },
            StaticEdgeRecord {
                edge_id: edge_eth_partial.clone(),
                instance_key: "inst-3".into(),
                pool_address: p3,
                token_in: native_zero,
                token_out: token_out_erc20,
                state_resource_key: "p3".into(),
                conflict_resources: vec!["p3".into()],
                is_standby: false,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".into(),
                protocol_action: None,
                edge_kind: "swap".into(),
            },
            StaticEdgeRecord {
                edge_id: edge_eth_full.clone(),
                instance_key: "inst-4".into(),
                pool_address: p4,
                token_in: native_zero,
                token_out: token_out_erc20,
                state_resource_key: "p4".into(),
                conflict_resources: vec!["p4".into()],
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

    let quoter = MdbxSingleLegQuoter {
        backend,
        block_ctx,
        executor,
        gas_limit: Some(1_000_000),
        build_calldata: move |req: &EdgeProbeRequest| {
            let credit_out = encode_set_bal(executor, expected_out);
            if req.edge_id == edge_erc20_partial {
                // Leave 50% of ERC-20 `token_in` unspent -> real `amount_spent = 0.5 * amount_in`.
                Ok(encode_exec_call(
                    token_in_erc20,
                    U256::ZERO,
                    token_out_erc20,
                    68,
                    encode_set_bal(executor, half_remaining),
                    credit_out,
                ))
            } else if req.edge_id == edge_erc20_full {
                // Spend 100% of ERC-20 `token_in` -> real `amount_spent = amount_in`.
                Ok(encode_exec_call(
                    token_in_erc20,
                    U256::ZERO,
                    token_out_erc20,
                    68,
                    encode_set_bal(executor, U256::ZERO),
                    credit_out,
                ))
            } else if req.edge_id == edge_eth_partial {
                // Send only 50% of native ETH to burn sink -> real `amount_spent = 0.5 * amount_in`.
                Ok(encode_exec_call(
                    burn_sink,
                    half_remaining,
                    token_out_erc20,
                    0,
                    [0u8; 68],
                    credit_out,
                ))
            } else {
                // Send 100% of native ETH to burn sink -> real `amount_spent = amount_in`.
                Ok(encode_exec_call(
                    burn_sink,
                    amount_in,
                    token_out_erc20,
                    0,
                    [0u8; 68],
                    credit_out,
                ))
            }
        },
    };

    // 1. Verify MdbxSingleLegQuoter directly reports exact real `amount_spent_raw` (NO fabrication!)
    let probe_erc20_p = quoter
        .probe_edge(
            &EdgeProbeRequest {
                edge_id: "edge-mdbx-erc20-partial-50pct".into(),
                instance_key: "inst-1".into(),
                pool_address: p1,
                token_in: token_in_erc20,
                token_out: token_out_erc20,
                amount_in_raw: amount_in,
                block_number: block_num + 1,
                block_hash: B256::repeat_byte(0xcd),
            },
            &clock,
        )
        .expect("probe erc20 partial");
    assert_eq!(probe_erc20_p.amount_out_raw, Some(expected_out));
    assert_eq!(
        probe_erc20_p.amount_spent_raw,
        Some(half_remaining),
        "P0: MdbxSingleLegQuoter MUST measure real ERC-20 pre_in - post_in (50% spent), NEVER fabricate amount_in!"
    );

    let probe_eth_p = quoter
        .probe_edge(
            &EdgeProbeRequest {
                edge_id: "edge-mdbx-eth-partial-50pct".into(),
                instance_key: "inst-3".into(),
                pool_address: p3,
                token_in: native_zero,
                token_out: token_out_erc20,
                amount_in_raw: amount_in,
                block_number: block_num + 1,
                block_hash: B256::repeat_byte(0xcd),
            },
            &clock,
        )
        .expect("probe eth partial");
    assert_eq!(probe_eth_p.amount_out_raw, Some(expected_out));
    assert_eq!(
        probe_eth_p.amount_spent_raw,
        Some(half_remaining),
        "P0: MdbxSingleLegQuoter MUST measure real native ETH pre_in - post_in (50% spent)!"
    );

    // 2. Drive ALL 4 edges through L0PricingEngine::apply_block_update and prove <99% partial fills
    //    are REJECTED (QuoteFailed, excluded from QuoteOverlay) while 100% fills are ACCEPTED!
    let base_hdr = BlockHeaderSummary {
        number: block_num,
        hash: head_hash,
        parent_hash: B256::ZERO,
        timestamp_sec: 1_798_217_555,
        base_fee_per_gas_wei: 1_000_000_000,
        gas_limit: 30_000_000,
        gas_used: 15_000_000,
        slot: None,
    };
    let init_snap = initial_snapshot_for(Arc::clone(&topology), &base_hdr, BTreeMap::new());
    let mut engine = L0PricingEngine::new(
        L0PricingConfig {
            reference_weth_input: amount_in,
            overlay_publish_mode: OverlayPublishMode::IncrementalDelta,
            offload_to_bulk_pool: false,
            ..Default::default()
        },
        EXPECTED_STAGE0_CONTINUATION_IDENTITY.to_string(),
        B256::repeat_byte(0x99),
        init_snap,
        BTreeMap::new(),
    );

    let mut touch = BlockTouchSet::default();
    touch.direct_pools.insert(p1);
    touch.direct_pools.insert(p2);
    touch.direct_pools.insert(p3);
    touch.direct_pools.insert(p4);
    let next_hdr = BlockHeaderSummary {
        number: block_num + 1,
        hash: B256::repeat_byte(0xcd),
        parent_hash: head_hash,
        timestamp_sec: 1_798_217_567,
        base_fee_per_gas_wei: 1_000_000_000,
        gas_limit: 30_000_000,
        gas_used: 15_000_000,
        slot: None,
    };

    // Synthetic 4-edge topology has no WETH->token_in_erc20 leg; pass explicit ERC-20 overrides
    // while native ETH legs (`Address::ZERO`) resolve directly from `token_ref_amounts[Address::ZERO]`.
    let erc20_overrides = BTreeMap::from([
        ("edge-mdbx-erc20-partial-50pct".to_string(), amount_in),
        ("edge-mdbx-erc20-full-100pct".to_string(), amount_in),
    ]);
    let (_outcome, snap) = engine
        .apply_block_update(
            &BlockPricingInput {
                header: next_hdr,
                next_base_fee_wei: 1_000_000_000,
                touch_set: touch,
                force_refresh_keys: vec![],
                disabled_edge_ids: BTreeSet::new(),
                amount_in_overrides: erc20_overrides,
            },
            &quoter,
            &clock,
        )
        .expect("apply_block_update with MdbxSingleLegQuoter");

    // Partial fills MUST be rejected and excluded from QuoteOverlay!
    assert_eq!(
        engine.row("edge-mdbx-erc20-partial-50pct").map(|r| r.status),
        Some(EffectiveMidStatus::QuoteFailed)
    );
    assert!(
        !snap
            .quote_overlay
            .quotes
            .contains_key("edge-mdbx-erc20-partial-50pct")
    );
    assert_eq!(
        engine.row("edge-mdbx-eth-partial-50pct").map(|r| r.status),
        Some(EffectiveMidStatus::QuoteFailed)
    );
    assert!(
        !snap
            .quote_overlay
            .quotes
            .contains_key("edge-mdbx-eth-partial-50pct")
    );

    // 100% fills MUST be accepted with exact amount_out & amount_spent == amount_in!
    assert_eq!(
        engine.row("edge-mdbx-erc20-full-100pct").map(|r| r.status),
        Some(EffectiveMidStatus::Quoted)
    );
    assert_eq!(
        snap.quote_overlay
            .quotes
            .get("edge-mdbx-erc20-full-100pct")
            .map(|q| q.amount_out_raw),
        Some(expected_out)
    );
    assert_eq!(
        engine.row("edge-mdbx-eth-full-100pct").map(|r| r.status),
        Some(EffectiveMidStatus::Quoted)
    );
    assert_eq!(
        snap.quote_overlay
            .quotes
            .get("edge-mdbx-eth-full-100pct")
            .map(|q| q.amount_out_raw),
        Some(expected_out)
    );

    eprintln!(
        "[Stage 2A.5 PASS] LiveMdbxStateBackend + MdbxSingleLegQuoter measured exact pre_in-post_in \
         for both ERC-20 & native ETH: 50% partial fills rejected as QuoteFailed, 100% fills accepted!"
    );
}

// ─── E2E #1 (P0-01): Two-Block Incremental Pricing -> UnifiedEnumTable::from_block_snapshot() ──

#[test]
fn e2e_1_two_block_incremental_pricing_to_unified_enum_table() {
    let weth: Address = WETH.parse().expect("weth");
    let usdc: Address = USDC.parse().expect("usdc");
    let dai: Address = DAI.parse().expect("dai");
    let pool_a = Address::repeat_byte(0xa1);
    let pool_b = Address::repeat_byte(0xb2);
    let pool_c = Address::repeat_byte(0xc3);
    let pool_d = Address::repeat_byte(0xd4);

    let topo = StaticTopology::build(
        1,
        "e2e1-p0-01",
        B256::repeat_byte(0x01),
        vec![
            make_topology_edge("edge-a", pool_a, weth, usdc, "1:pool-a"),
            make_topology_edge("edge-b", pool_b, usdc, weth, "1:pool-b"),
            make_topology_edge("edge-c", pool_c, weth, dai, "1:pool-c"),
            make_topology_edge("edge-d", pool_d, dai, weth, "1:pool-d"),
        ],
    );

    let hdr0 = BlockHeaderSummary {
        number: 100,
        hash: B256::repeat_byte(0x10),
        parent_hash: B256::repeat_byte(0x0f),
        timestamp_sec: 1_798_300_000,
        base_fee_per_gas_wei: 1_000_000_000,
        gas_limit: 30_000_000,
        gas_used: 15_000_000,
        slot: None,
    };
    let init_snap = initial_snapshot_for(Arc::clone(&topo), &hdr0, BTreeMap::new());

    // Use DEFAULT config (`OverlayPublishMode::IncrementalDelta`) to prove P0-01!
    let mut cfg = L0PricingConfig::default();
    assert_eq!(cfg.overlay_publish_mode, OverlayPublishMode::IncrementalDelta);
    cfg.offload_to_bulk_pool = false;
    cfg.reference_weth_input = U256::from(1_000_000u64);
    let mut engine = L0PricingEngine::new(
        cfg,
        EXPECTED_STAGE0_CONTINUATION_IDENTITY.to_string(),
        B256::repeat_byte(0x22),
        init_snap,
        BTreeMap::new(),
    );
    let clock = VirtualClock::new(1_798_300_000_000);

    struct ScriptedQuoter {
        outcomes: BTreeMap<String, Result<U256, String>>,
    }
    impl L0EdgeQuoter for ScriptedQuoter {
        fn probe_edge(
            &self,
            req: &EdgeProbeRequest,
            _clock: &dyn RuntimeClock,
        ) -> Result<EdgeProbeResult, String> {
            match self.outcomes.get(&req.edge_id) {
                Some(Ok(out)) => Ok(EdgeProbeResult {
                    amount_in_raw: req.amount_in_raw,
                    amount_out_raw: Some(*out),
                    amount_spent_raw: Some(req.amount_in_raw),
                    evm_revert_observed: false,
                    unsupported: false,
                    disable_for_run: false,
                    gas_used: 0,
                }),
                Some(Err(msg)) => Err(msg.clone()),
                None => Ok(EdgeProbeResult {
                    amount_in_raw: req.amount_in_raw,
                    amount_out_raw: None,
                    amount_spent_raw: None,
                    evm_revert_observed: true,
                    unsupported: false,
                    disable_for_run: false,
                    gas_used: 0,
                }),
            }
        }
    }

    let enum_cycles = |snap: &BlockSnapshot| -> BTreeSet<String> {
        let table =
            UnifiedEnumTable::from_block_snapshot(snap, weth, true).expect("build enum table");
        let weth_id = table.token_id(&weth).expect("weth id");
        let res = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 4,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: true,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(32),
                threads: 1,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("enumerate");
        res.cycles
            .iter()
            .map(|c| canonical_cycle_route_key(&c.edge_ids))
            .collect()
    };

    let key_ab = canonical_cycle_route_key(&["edge-a".into(), "edge-b".into()]);
    let key_cd = canonical_cycle_route_key(&["edge-c".into(), "edge-d".into()]);

    // Block H (101): quote all 4 edges -> BOTH A->B and C->D profitable (+404 bps)
    let hdr_h = BlockHeaderSummary {
        number: 101,
        hash: B256::repeat_byte(0x11),
        parent_hash: hdr0.hash,
        timestamp_sec: hdr0.timestamp_sec + 12,
        ..hdr0.clone()
    };
    let mut touch_h = BlockTouchSet::default();
    for p in [pool_a, pool_b, pool_c, pool_d] {
        touch_h.direct_pools.insert(p);
    }
    let quoter_h = ScriptedQuoter {
        outcomes: BTreeMap::from([
            ("edge-a".into(), Ok(U256::from(1_020_000u64))),
            ("edge-b".into(), Ok(U256::from(1_020_000u64))),
            ("edge-c".into(), Ok(U256::from(1_020_000u64))),
            ("edge-d".into(), Ok(U256::from(1_020_000u64))),
        ]),
    };
    let (_out_h, snap_h) = engine
        .apply_block_update(
            &BlockPricingInput {
                header: hdr_h.clone(),
                next_base_fee_wei: hdr_h.base_fee_per_gas_wei,
                touch_set: touch_h,
                force_refresh_keys: vec![],
                disabled_edge_ids: BTreeSet::new(),
                amount_in_overrides: BTreeMap::new(),
            },
            &quoter_h,
            &clock,
        )
        .expect("block H");
    assert_eq!(snap_h.quote_overlay.quotes.len(), 4);
    let cycles_h = enum_cycles(&snap_h);
    assert!(cycles_h.contains(&key_ab));
    assert!(cycles_h.contains(&key_cd));

    // Block H+1 (102): ONLY edge-a (refreshed to 1_050_000) and edge-c (FAILS!) are touched.
    // edge-b & edge-d are UNTOUCHED -> MUST survive in `snap_h1.quote_overlay.quotes`!
    // edge-c FAILS -> MUST vanish from `quotes` and enter `disabled_edge_ids` + `removed_edge_ids`!
    let hdr_h1 = BlockHeaderSummary {
        number: 102,
        hash: B256::repeat_byte(0x12),
        parent_hash: hdr_h.hash,
        timestamp_sec: hdr_h.timestamp_sec + 12,
        ..hdr_h.clone()
    };
    let mut touch_h1 = BlockTouchSet::default();
    touch_h1.direct_pools.insert(pool_a);
    touch_h1.direct_pools.insert(pool_c);
    let quoter_h1 = ScriptedQuoter {
        outcomes: BTreeMap::from([
            ("edge-a".into(), Ok(U256::from(1_050_000u64))),
            ("edge-c".into(), Err("pool reverted".into())),
        ]),
    };
    let (_out_h1, snap_h1) = engine
        .apply_block_update(
            &BlockPricingInput {
                header: hdr_h1.clone(),
                next_base_fee_wei: hdr_h1.base_fee_per_gas_wei,
                touch_set: touch_h1,
                force_refresh_keys: vec![],
                disabled_edge_ids: BTreeSet::new(),
                amount_in_overrides: BTreeMap::new(),
            },
            &quoter_h1,
            &clock,
        )
        .expect("block H+1");
    assert!(Arc::ptr_eq(&snap_h.static_topology, &snap_h1.static_topology));
    assert!(snap_h.quote_overlay.quotes.shared_shard_count(&snap_h1.quote_overlay.quotes) >= 250);
    // Logically complete view: 3 active quotes (edge-a updated, edge-b & edge-d unchanged, edge-c removed!)
    assert_eq!(snap_h1.quote_overlay.quotes.len(), 3);
    assert_eq!(
        snap_h1.quote_overlay.quotes.get("edge-a").map(|q| q.amount_out_raw),
        Some(U256::from(1_050_000u64))
    );
    assert_eq!(
        snap_h1.quote_overlay.quotes.get("edge-b").map(|q| q.amount_out_raw),
        Some(U256::from(1_020_000u64))
    );
    assert_eq!(
        snap_h1.quote_overlay.quotes.get("edge-d").map(|q| q.amount_out_raw),
        Some(U256::from(1_020_000u64))
    );
    assert!(
        !snap_h1.quote_overlay.quotes.contains_key("edge-c"),
        "P0-01: failed edge MUST vanish from quotes (never stale!)"
    );
    assert!(snap_h1.quote_overlay.disabled_edge_ids.contains("edge-c"));
    assert!(snap_h1.quote_overlay.removed_edge_ids.contains("edge-c"));
    assert_eq!(
        snap_h1.quote_overlay.changed_edge_ids,
        BTreeSet::from(["edge-a".to_string()])
    );

    let cycles_h1 = enum_cycles(&snap_h1);
    assert!(
        cycles_h1.contains(&key_ab),
        "P0-01: A->B MUST survive on H+1 because untouched B persists in ShardedQuoteMap"
    );
    assert!(
        !cycles_h1.contains(&key_cd),
        "P0-01: C->D MUST vanish on H+1 because failed C is removed & disabled"
    );

    // Block H+2 (103): edge-c RECOVERS with fresh valid quote 1_030_000!
    // MUST be removed from disabled_edge_ids, inserted into quotes + changed_edge_ids, and C->D returns!
    let hdr_h2 = BlockHeaderSummary {
        number: 103,
        hash: B256::repeat_byte(0x13),
        parent_hash: hdr_h1.hash,
        timestamp_sec: hdr_h1.timestamp_sec + 12,
        ..hdr_h1.clone()
    };
    let mut touch_h2 = BlockTouchSet::default();
    touch_h2.direct_pools.insert(pool_c);
    let quoter_h2 = ScriptedQuoter {
        outcomes: BTreeMap::from([("edge-c".into(), Ok(U256::from(1_030_000u64)))]),
    };
    let (_out_h2, snap_h2) = engine
        .apply_block_update(
            &BlockPricingInput {
                header: hdr_h2,
                next_base_fee_wei: 1_000_000_000,
                touch_set: touch_h2,
                force_refresh_keys: vec![],
                disabled_edge_ids: BTreeSet::new(),
                amount_in_overrides: BTreeMap::new(),
            },
            &quoter_h2,
            &clock,
        )
        .expect("block H+2 recovery");
    assert_eq!(snap_h2.quote_overlay.quotes.len(), 4);
    assert_eq!(
        snap_h2.quote_overlay.quotes.get("edge-c").map(|q| q.amount_out_raw),
        Some(U256::from(1_030_000u64))
    );
    assert!(!snap_h2.quote_overlay.disabled_edge_ids.contains("edge-c"));
    assert!(snap_h2.quote_overlay.changed_edge_ids.contains("edge-c"));
    assert!(snap_h2.quote_overlay.removed_edge_ids.is_empty());

    let cycles_h2 = enum_cycles(&snap_h2);
    assert!(cycles_h2.contains(&key_ab));
    assert!(
        cycles_h2.contains(&key_cd),
        "P0-01: recovered edge-c MUST restore C->D cycle in UnifiedEnumTable"
    );
}

// ─── P0-03: 5-Hop Unvalued Raw Quotes Decoupled from 3-Hop WETH Valuation Marks ──

#[test]
fn p0_03_unvalued_5hop_raw_quotes_preserved_without_weth_marks() {
    let weth: Address = WETH.parse().expect("weth");
    let tok_a = Address::repeat_byte(0xa1);
    let tok_b = Address::repeat_byte(0xb2);
    let tok_c = Address::repeat_byte(0xc3);
    let tok_d = Address::repeat_byte(0xd4);
    let p1 = Address::repeat_byte(0x11);
    let p2 = Address::repeat_byte(0x12);
    let p3 = Address::repeat_byte(0x13);
    let p4 = Address::repeat_byte(0x14);
    let p5 = Address::repeat_byte(0x15);

    // Exact P0-03 counterexample: unidirectional 5-hop WETH -> A -> B -> C -> D -> WETH
    let topo = StaticTopology::build(
        1,
        "p0-03-5hop",
        B256::ZERO,
        vec![
            make_topology_edge("e-weth-a", p1, weth, tok_a, "1:p1"),
            make_topology_edge("e-a-b", p2, tok_a, tok_b, "1:p2"),
            make_topology_edge("e-b-c", p3, tok_b, tok_c, "1:p3"),
            make_topology_edge("e-c-d", p4, tok_c, tok_d, "1:p4"),
            make_topology_edge("e-d-weth", p5, tok_d, weth, "1:p5"),
        ],
    );
    let hdr0 = BlockHeaderSummary {
        number: 200,
        hash: B256::repeat_byte(0x20),
        parent_hash: B256::repeat_byte(0x1f),
        timestamp_sec: 1_798_300_000,
        base_fee_per_gas_wei: 1_000_000_000,
        gas_limit: 30_000_000,
        gas_used: 15_000_000,
        slot: None,
    };
    let hdr1 = BlockHeaderSummary {
        number: 201,
        hash: B256::repeat_byte(0x21),
        parent_hash: hdr0.hash,
        timestamp_sec: hdr0.timestamp_sec + 12,
        ..hdr0.clone()
    };
    let cfg = L0PricingConfig {
        offload_to_bulk_pool: false,
        reference_weth_input: U256::from(100u64),
        ..L0PricingConfig::default()
    };
    let mut engine = L0PricingEngine::new(
        cfg,
        EXPECTED_STAGE0_CONTINUATION_IDENTITY.to_string(),
        B256::ZERO,
        initial_snapshot_for(Arc::clone(&topo), &hdr0, BTreeMap::new()),
        BTreeMap::new(),
    );

    struct Plus1PctQuoter;
    impl L0EdgeQuoter for Plus1PctQuoter {
        fn probe_edge(
            &self,
            _req: &EdgeProbeRequest,
            _clock: &dyn RuntimeClock,
        ) -> Result<EdgeProbeResult, String> {
            Ok(EdgeProbeResult {
                amount_in_raw: U256::from(100u64),
                amount_out_raw: Some(U256::from(101u64)),
                amount_spent_raw: Some(U256::from(100u64)),
                evm_revert_observed: false,
                unsupported: false,
                disable_for_run: false,
                gas_used: 0,
            })
        }
    }

    let mut touch = BlockTouchSet::default();
    for p in [p1, p2, p3, p4, p5] {
        touch.direct_pools.insert(p);
    }
    let clock = VirtualClock::new(1_798_300_012_000);
    let (_out, snap) = engine
        .apply_block_update(
            &BlockPricingInput {
                header: hdr1,
                next_base_fee_wei: 1_000_000_000,
                touch_set: touch,
                force_refresh_keys: vec![],
                disabled_edge_ids: BTreeSet::new(),
                amount_in_overrides: BTreeMap::new(),
            },
            &Plus1PctQuoter,
            &clock,
        )
        .expect("5-hop pricing");

    // 3-hop reverse WETH marks reach D (1-hop), C (2-hop), B (3-hop), NOT A (4-hop)!
    let marks = &snap.quote_overlay.token_to_weth_ratios;
    assert!(marks.contains_key(&weth));
    assert!(marks.contains_key(&tok_d));
    assert!(marks.contains_key(&tok_c));
    assert!(marks.contains_key(&tok_b));
    assert!(
        !marks.contains_key(&tok_a),
        "token A is 4 hops from WETH so 3-hop valuation has no mark for A"
    );

    // P0-03: ALL 5 raw executable quotes (including WETH->A and A->B!) MUST survive intact!
    assert_eq!(snap.quote_overlay.quotes.len(), 5);
    for eid in ["e-weth-a", "e-a-b", "e-b-c", "e-c-d", "e-d-weth"] {
        let q = snap
            .quote_overlay
            .quotes
            .get(eid)
            .unwrap_or_else(|| panic!("P0-03: missing executable quote for {eid}"));
        assert_eq!(q.amount_in_raw, U256::from(100u64));
        assert_eq!(q.amount_out_raw, U256::from(101u64));
    }
    assert!(snap.quote_overlay.disabled_edge_ids.is_empty());
    assert!(snap.quote_overlay.removed_edge_ids.is_empty());
}

// ─── E2E #6 (L0, P0-08): Multi-Block Fork Strict Parent Continuity & Catch-Up Parity ──

#[test]
fn e2e_6_l0_multi_block_fork_strict_parent_continuity_and_catchup() {
    let weth: Address = WETH.parse().expect("weth");
    let usdc: Address = USDC.parse().expect("usdc");
    let dai: Address = DAI.parse().expect("dai");
    let usdt: Address = USDT.parse().expect("usdt");

    let pool_x = Address::repeat_byte(0x51); // changes on A102 ONLY
    let pool_p = Address::repeat_byte(0x52); // changes on B102 ONLY (NOT A102, NOT B103!)
    let pool_y = Address::repeat_byte(0x53); // changes on B103 ONLY

    let topo = StaticTopology::build(
        1,
        "e2e6-p0-08",
        B256::repeat_byte(0x66),
        vec![
            make_topology_edge("edge-x", pool_x, usdc, weth, "1:pool-x"),
            make_topology_edge("edge-p", pool_p, dai, weth, "1:pool-p"),
            make_topology_edge("edge-y", pool_y, usdt, weth, "1:pool-y"),
        ],
    );

    let mk_hdr = |num: u64, h: u8, ph: u8| BlockHeaderSummary {
        number: num,
        hash: B256::repeat_byte(h),
        parent_hash: B256::repeat_byte(ph),
        timestamp_sec: 1_798_400_000 + num * 12,
        base_fee_per_gas_wei: 1_000_000_000,
        gas_limit: 30_000_000,
        gas_used: 15_000_000,
        slot: None,
    };

    let h_a100 = mk_hdr(100, 0xa0, 0x9f);
    let h_a101 = mk_hdr(101, 0xa1, 0xa0);
    let h_a102 = mk_hdr(102, 0xa2, 0xa1);
    let h_b102 = mk_hdr(102, 0xb2, 0xa1);
    let h_b103 = mk_hdr(103, 0xb3, 0xb2);
    let h_skip104 = mk_hdr(104, 0xa4, 0xa3);

    struct BlockMapQuoter {
        prices: BTreeMap<(B256, String), U256>,
    }
    impl L0EdgeQuoter for BlockMapQuoter {
        fn probe_edge(
            &self,
            req: &EdgeProbeRequest,
            _clock: &dyn RuntimeClock,
        ) -> Result<EdgeProbeResult, String> {
            let out = *self
                .prices
                .get(&(req.block_hash, req.edge_id.clone()))
                .ok_or_else(|| {
                    format!(
                        "missing scripted quote for ({:#x}, {})",
                        req.block_hash, req.edge_id
                    )
                })?;
            Ok(EdgeProbeResult {
                amount_in_raw: req.amount_in_raw,
                amount_out_raw: Some(out),
                amount_spent_raw: Some(req.amount_in_raw),
                evm_revert_observed: false,
                unsupported: false,
                disable_for_run: false,
                gas_used: 0,
            })
        }
    }

    // Ground-truth per-block state on Branch A and Branch B:
    let mut prices = BTreeMap::new();
    // A101: all 3 pools = 101_000
    for eid in ["edge-x", "edge-p", "edge-y"] {
        prices.insert((h_a101.hash, eid.to_string()), U256::from(101_000u64));
    }
    // A102: X changes to 1_020_000; P & Y stay 101_000
    prices.insert((h_a102.hash, "edge-x".into()), U256::from(1_020_000u64));
    prices.insert((h_a102.hash, "edge-p".into()), U256::from(101_000u64));
    prices.insert((h_a102.hash, "edge-y".into()), U256::from(101_000u64));
    // B102: X stays 101_000; P changes to 7_777_000; Y stays 101_000
    prices.insert((h_b102.hash, "edge-x".into()), U256::from(101_000u64));
    prices.insert((h_b102.hash, "edge-p".into()), U256::from(7_777_000u64));
    prices.insert((h_b102.hash, "edge-y".into()), U256::from(101_000u64));
    // B103: X stays 101_000; P stays 7_777_000; Y changes to 3_030_000
    prices.insert((h_b103.hash, "edge-x".into()), U256::from(101_000u64));
    prices.insert((h_b103.hash, "edge-p".into()), U256::from(7_777_000u64));
    prices.insert((h_b103.hash, "edge-y".into()), U256::from(3_030_000u64));
    let quoter = BlockMapQuoter { prices };

    let cfg = L0PricingConfig {
        offload_to_bulk_pool: false,
        reference_weth_input: U256::from(100_000u64),
        ..L0PricingConfig::default()
    };
    let clock = VirtualClock::new(1_798_400_000_000);

    let mut engine = L0PricingEngine::new(
        cfg.clone(),
        EXPECTED_STAGE0_CONTINUATION_IDENTITY.to_string(),
        B256::repeat_byte(0x01),
        initial_snapshot_for(Arc::clone(&topo), &h_a100, BTreeMap::new()),
        BTreeMap::new(),
    );

    // Synthetic 3-edge fork test has no WETH->(USDC/DAI/USDT) conversion legs, so pass explicit
    // per-edge input overrides under U1 (zero raw WETH fallback for arbitrary non-WETH tokens).
    let synthetic_overrides = BTreeMap::from([
        ("edge-x".to_string(), U256::from(100_000u64)),
        ("edge-p".to_string(), U256::from(100_000u64)),
        ("edge-y".to_string(), U256::from(100_000u64)),
    ]);

    // Apply A101 (all 3 pools touched) then A102 (only pool_x touched).
    let mut touch_all = BlockTouchSet::default();
    for p in [pool_x, pool_p, pool_y] {
        touch_all.direct_pools.insert(p);
    }
    let _ = engine
        .apply_block_update(
            &BlockPricingInput {
                header: h_a101.clone(),
                next_base_fee_wei: h_a101.base_fee_per_gas_wei,
                touch_set: touch_all.clone(),
                force_refresh_keys: vec![],
                disabled_edge_ids: BTreeSet::new(),
                amount_in_overrides: synthetic_overrides.clone(),
            },
            &quoter,
            &clock,
        )
        .expect("A101");

    let mut touch_x = BlockTouchSet::default();
    touch_x.direct_pools.insert(pool_x);
    let (_o_a102, snap_a102) = engine
        .apply_block_update(
            &BlockPricingInput {
                header: h_a102.clone(),
                next_base_fee_wei: h_a102.base_fee_per_gas_wei,
                touch_set: touch_x,
                force_refresh_keys: vec![],
                disabled_edge_ids: BTreeSet::new(),
                amount_in_overrides: synthetic_overrides.clone(),
            },
            &quoter,
            &clock,
        )
        .expect("A102");
    assert_eq!(
        snap_a102.quote_overlay.quotes.get("edge-x").map(|q| q.amount_out_raw),
        Some(U256::from(1_020_000u64))
    );

    // 1. P0-08: Applying B103 directly onto A102 (missing B102!) MUST FAIL CLOSED with NeedsFullRebaseline
    //    and MUST NOT mutate engine state!
    let mut touch_y = BlockTouchSet::default();
    touch_y.direct_pools.insert(pool_y);
    let input_b103 = BlockPricingInput {
        header: h_b103.clone(),
        next_base_fee_wei: h_b103.base_fee_per_gas_wei,
        touch_set: touch_y,
        force_refresh_keys: vec![],
        disabled_edge_ids: BTreeSet::new(),
        amount_in_overrides: synthetic_overrides.clone(),
    };
    let direct_b103_err = engine
        .apply_block_update_checked(&input_b103, &quoter, &clock)
        .expect_err("P0-08: applying B103 directly onto A102 MUST fail closed");
    assert!(
        matches!(direct_b103_err, L0PricingApplyError::NeedsFullRebaseline(_)),
        "expected NeedsFullRebaseline, got {direct_b103_err:?}"
    );
    assert_eq!(engine.current_snapshot().block_hash, h_a102.hash);
    assert_eq!(
        engine.row("edge-x").and_then(|r| r.amount_out),
        Some(U256::from(1_020_000u64)),
        "failed parent continuity check must leave engine state untouched at A102"
    );

    // 2. P0-08: Skipped height (A102 -> A104) MUST ALSO FAIL CLOSED with NeedsFullRebaseline!
    let skip_err = engine
        .apply_block_update_checked(
            &BlockPricingInput {
                header: h_skip104,
                next_base_fee_wei: 1_000_000_000,
                touch_set: BlockTouchSet::default(),
                force_refresh_keys: vec![],
                disabled_edge_ids: BTreeSet::new(),
                amount_in_overrides: synthetic_overrides.clone(),
            },
            &quoter,
            &clock,
        )
        .expect_err("P0-08: skipped height H -> H+2 must fail closed");
    assert!(matches!(skip_err, L0PricingApplyError::NeedsFullRebaseline(_)));

    // 3. P0-08: Replay intermediate catch-up branch `[B102, B103]` in strict parent order!
    let mut touch_p = BlockTouchSet::default();
    touch_p.direct_pools.insert(pool_p);
    let input_b102 = BlockPricingInput {
        header: h_b102.clone(),
        next_base_fee_wei: h_b102.base_fee_per_gas_wei,
        touch_set: touch_p,
        force_refresh_keys: vec![],
        disabled_edge_ids: BTreeSet::new(),
        amount_in_overrides: synthetic_overrides.clone(),
    };
    let catchup = engine
        .apply_catchup_blocks(&[input_b102, input_b103], &quoter, &clock)
        .expect("catch-up [B102, B103] must rewind A102->A101 and apply B102->B103 cleanly");
    assert_eq!(catchup.len(), 2);
    let snap_b103 = &catchup[1].1;
    assert_eq!(snap_b103.block_number, 103);
    assert_eq!(snap_b103.block_hash, h_b103.hash);
    assert_eq!(
        snap_b103.quote_overlay.quotes.get("edge-x").map(|q| q.amount_out_raw),
        Some(U256::from(101_000u64)),
        "orphaned A102 quote on pool X must be rolled back to A101"
    );
    assert_eq!(
        snap_b103.quote_overlay.quotes.get("edge-p").map(|q| q.amount_out_raw),
        Some(U256::from(7_777_000u64)),
        "B102-only pool P MUST reflect B102 price (zero stale A101 price!)"
    );
    assert_eq!(
        snap_b103.quote_overlay.quotes.get("edge-y").map(|q| q.amount_out_raw),
        Some(U256::from(3_030_000u64))
    );

    // 4. Compare incremental reorg-catchup snapshot at B103 against a fresh full rebuild at B103!
    let mut full_engine = L0PricingEngine::new(
        cfg,
        EXPECTED_STAGE0_CONTINUATION_IDENTITY.to_string(),
        B256::repeat_byte(0x01),
        initial_snapshot_for(Arc::clone(&topo), &h_b102, BTreeMap::new()),
        BTreeMap::new(),
    );
    let (_full_out, full_snap_b103) = full_engine
        .apply_block_update(
            &BlockPricingInput {
                header: h_b103,
                next_base_fee_wei: 1_000_000_000,
                touch_set: touch_all,
                force_refresh_keys: vec![],
                disabled_edge_ids: BTreeSet::new(),
                amount_in_overrides: synthetic_overrides,
            },
            &quoter,
            &clock,
        )
        .expect("full rebuild at B103");
    assert_eq!(
        snap_b103.quote_overlay.quotes,
        full_snap_b103.quote_overlay.quotes,
        "reorg catch-up [B102, B103] quotes MUST equal full rebuild at B103 1:1!"
    );
    assert_eq!(
        snap_b103.quote_overlay.disabled_edge_ids,
        full_snap_b103.quote_overlay.disabled_edge_ids
    );
    assert_eq!(
        snap_b103.quote_overlay.token_to_weth_ratios,
        full_snap_b103.quote_overlay.token_to_weth_ratios
    );
}

// ─── P0-09: Separated EdgeId vs StateResourceKey + Invalidations/Fallbacks Propagation ──

#[test]
fn p0_09_passive_extra_address_and_invalidations_fallbacks_propagate_to_l0() {
    let weth: Address = WETH.parse().expect("weth");
    let usdc: Address = USDC.parse().expect("usdc");
    let dai: Address = DAI.parse().expect("dai");

    let pool_passive = Address::repeat_byte(0x71);
    let pool_fb_leg = Address::repeat_byte(0x72);
    let pool_inv_leg = Address::repeat_byte(0x73);
    let mgr_inv = Address::repeat_byte(0x74);

    let leg_passive = "candidate-edge:v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let sk_passive = format!("1:{pool_passive:#x}");
    let leg_fb = "candidate-edge:v1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    let sk_fb = format!("1:{pool_fb_leg:#x}");
    let leg_inv = "candidate-edge:v1:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
    let sk_inv = format!("1:{pool_inv_leg:#x}");
    let leg_mgr_inv = "candidate-edge:v1:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";
    let sk_mgr_inv = format!("1:{mgr_inv:#x}:0x{}", "11".repeat(32));

    // Build real TouchIndex with pool_passive registered (leg_id != state_key!).
    let refresh_idx = PoolLegRefreshIndex::build_published(&[PoolLegBinding {
        pool_address: pool_passive,
        pool_id: None,
        pool_namespace: None,
        leg_id: leg_passive.to_string(),
        state_key: sk_passive.clone(),
        activity: None,
    }])
    .expect("build PoolLegRefreshIndex");
    let empty_scopes = Arc::new(CompiledPoolLogScopes::default());
    let touch_index = TouchIndex::from_dispatchers(
        ScopedPoolLegDispatcher::new(vec![ScopedPoolLegSlice {
            scope_id: "0x022c0d9f".into(),
            index: refresh_idx,
            pool_log_scopes: Arc::clone(&empty_scopes),
        }]),
        None,
        empty_scopes,
    );

    // Match block with ZERO direct logs and ONLY `extra_passive_addresses = Some(&[pool_passive])`!
    let mut match_res: BlockTouchMatchResult =
        touch_index.match_block_logs(&[], Some(&[pool_passive]));
    assert!(match_res.direct_pools.is_empty());
    assert!(match_res.direct_public_legs.is_empty());
    assert_eq!(
        match_res.passive_edge_ids,
        BTreeSet::from([leg_passive.to_string()]),
        "P0-09: passive_edge_ids must contain exact leg ID"
    );
    assert_eq!(
        match_res.passive_state_resource_keys,
        BTreeSet::from([sk_passive.clone()]),
        "P0-09: passive_state_resource_keys must contain true StateResourceKey, NOT leg ID"
    );
    assert_ne!(
        match_res.passive_edge_ids,
        match_res.passive_state_resource_keys
    );

    // Also add fallback_legs, invalidated_legs, and invalidated_managers to BlockTouchMatchResult
    match_res.fallback_legs.insert(leg_fb.to_string());
    match_res.invalidated_legs.insert(leg_inv.to_string());
    match_res.invalidated_managers.insert(mgr_inv);

    let touch_set = BlockTouchSet::from_match_result(&match_res, BTreeSet::new());
    assert!(touch_set.passive_edge_ids.contains(leg_passive));
    assert!(touch_set.passive_state_resource_keys.contains(&sk_passive));
    assert!(touch_set.fallback_legs.contains(leg_fb));
    assert!(touch_set.invalidated_legs.contains(leg_inv));
    assert!(touch_set.invalidated_managers.contains(&mgr_inv));

    // Build StaticTopology where leg_passive's state_resource_key is intentionally DIFFERENT
    // from `sk_passive` (e.g. a multi-resource key) to prove `passive_edge_ids` hits directly by EdgeId!
    let topo = StaticTopology::build(
        1,
        "p0-09-topo",
        B256::ZERO,
        vec![
            make_topology_edge(leg_passive, pool_passive, weth, usdc, "1:custom-passive-sk"),
            make_topology_edge(leg_fb, pool_fb_leg, usdc, weth, &sk_fb),
            make_topology_edge(leg_inv, pool_inv_leg, weth, dai, &sk_inv),
            make_topology_edge(leg_mgr_inv, mgr_inv, dai, weth, &sk_mgr_inv),
        ],
    );
    let hdr0 = BlockHeaderSummary {
        number: 300,
        hash: B256::repeat_byte(0x30),
        parent_hash: B256::repeat_byte(0x2f),
        timestamp_sec: 1_798_500_000,
        base_fee_per_gas_wei: 1_000_000_000,
        gas_limit: 30_000_000,
        gas_used: 15_000_000,
        slot: None,
    };
    let hdr1 = BlockHeaderSummary {
        number: 301,
        hash: B256::repeat_byte(0x31),
        parent_hash: hdr0.hash,
        timestamp_sec: hdr0.timestamp_sec + 12,
        ..hdr0.clone()
    };
    let init_quotes = BTreeMap::from([
        (
            leg_passive.to_string(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(1_000u64),
                amount_out_raw: U256::from(1_000u64),
            },
        ),
        (
            leg_inv.to_string(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(1_000u64),
                amount_out_raw: U256::from(1_000u64),
            },
        ),
    ]);
    let cfg = L0PricingConfig {
        offload_to_bulk_pool: false,
        reference_weth_input: U256::from(1_000u64),
        ..L0PricingConfig::default()
    };
    let mut engine = L0PricingEngine::new(
        cfg,
        EXPECTED_STAGE0_CONTINUATION_IDENTITY.to_string(),
        B256::ZERO,
        initial_snapshot_for(Arc::clone(&topo), &hdr0, init_quotes),
        BTreeMap::new(),
    );

    let empty_fr = resolve_dynamic_force_refresh_inputs(&[], &topo, None, 0);
    let dirty = engine.collect_dirty_edges(&touch_set, &empty_fr);
    assert!(
        dirty.contains(leg_passive),
        "P0-09: pool hit ONLY via extra_passive_addresses MUST enter dirty set"
    );
    assert!(dirty.contains(leg_fb), "P0-09: fallback_legs MUST enter dirty set");
    assert!(dirty.contains(leg_inv), "P0-09: invalidated_legs MUST enter dirty set");
    assert!(
        dirty.contains(leg_mgr_inv),
        "P0-09: invalidated_managers MUST enter dirty set"
    );

    struct InvalidationQuoter {
        leg_inv: String,
    }
    impl L0EdgeQuoter for InvalidationQuoter {
        fn probe_edge(
            &self,
            req: &EdgeProbeRequest,
            _clock: &dyn RuntimeClock,
        ) -> Result<EdgeProbeResult, String> {
            if req.edge_id == self.leg_inv {
                return Err("binding invalidated: call reverted".into());
            }
            Ok(EdgeProbeResult {
                amount_in_raw: req.amount_in_raw,
                amount_out_raw: Some(U256::from(2_500u64)),
                amount_spent_raw: Some(req.amount_in_raw),
                evm_revert_observed: false,
                unsupported: false,
                disable_for_run: false,
                gas_used: 0,
            })
        }
    }

    let clock = VirtualClock::new(1_798_500_012_000);
    let (out, snap1) = engine
        .apply_block_update(
            &BlockPricingInput {
                header: hdr1,
                next_base_fee_wei: 1_000_000_000,
                touch_set,
                force_refresh_keys: vec![],
                disabled_edge_ids: BTreeSet::new(),
                amount_in_overrides: BTreeMap::new(),
            },
            &InvalidationQuoter {
                leg_inv: leg_inv.to_string(),
            },
            &clock,
        )
        .expect("apply_block_update P0-09");
    assert_eq!(out.repriced_edge_count, 4);
    assert_eq!(
        snap1.quote_overlay.quotes.get(leg_passive).map(|q| q.amount_out_raw),
        Some(U256::from(2_500u64)),
        "P0-09: extra_passive_addresses pool MUST refresh its quote"
    );
    assert!(snap1.quote_overlay.quotes.contains_key(leg_fb));
    assert!(snap1.quote_overlay.quotes.contains_key(leg_mgr_inv));
    assert!(
        !snap1.quote_overlay.quotes.contains_key(leg_inv),
        "P0-09: failed invalidated leg MUST be removed from quotes (never stale!)"
    );
    assert!(snap1.quote_overlay.disabled_edge_ids.contains(leg_inv));
    assert!(snap1.quote_overlay.removed_edge_ids.contains(leg_inv));
}

// ─── P1-01: Indeterminate Balance Reads Rejected (NEVER Silently Substituted With 0) ──

#[test]
fn p1_01_indeterminate_balance_of_read_and_missing_amount_spent_rejected() {
    let weth: Address = WETH.parse().expect("weth");
    let usdc: Address = USDC.parse().expect("usdc");
    let pool = Address::repeat_byte(0x88);
    let topo = StaticTopology::build(
        1,
        "p1-01-topo",
        B256::ZERO,
        vec![make_topology_edge("edge-indet", pool, weth, usdc, "1:pool-indet")],
    );
    let hdr0 = BlockHeaderSummary {
        number: 400,
        hash: B256::repeat_byte(0x40),
        parent_hash: B256::repeat_byte(0x3f),
        timestamp_sec: 1_798_600_000,
        base_fee_per_gas_wei: 1_000_000_000,
        gas_limit: 30_000_000,
        gas_used: 15_000_000,
        slot: None,
    };
    let hdr1 = BlockHeaderSummary {
        number: 401,
        hash: B256::repeat_byte(0x41),
        parent_hash: hdr0.hash,
        timestamp_sec: hdr0.timestamp_sec + 12,
        ..hdr0.clone()
    };

    // 1. Coordinator MUST reject a quote with positive amount_out_raw when amount_spent_raw is None!
    struct MissingSpentQuoter;
    impl L0EdgeQuoter for MissingSpentQuoter {
        fn probe_edge(
            &self,
            req: &EdgeProbeRequest,
            _clock: &dyn RuntimeClock,
        ) -> Result<EdgeProbeResult, String> {
            Ok(EdgeProbeResult {
                amount_in_raw: req.amount_in_raw,
                amount_out_raw: Some(U256::from(5_000u64)),
                amount_spent_raw: None, // Indeterminate balance evidence!
                evm_revert_observed: false,
                unsupported: false,
                disable_for_run: false,
                gas_used: 0,
            })
        }
    }

    let cfg = L0PricingConfig {
        offload_to_bulk_pool: false,
        reference_weth_input: U256::from(1_000u64),
        ..L0PricingConfig::default()
    };
    let mut engine = L0PricingEngine::new(
        cfg,
        EXPECTED_STAGE0_CONTINUATION_IDENTITY.to_string(),
        B256::ZERO,
        initial_snapshot_for(
            Arc::clone(&topo),
            &hdr0,
            BTreeMap::from([(
                "edge-indet".to_string(),
                EdgeQuoteEntry {
                    amount_in_raw: U256::from(1_000u64),
                    amount_out_raw: U256::from(1_000u64),
                },
            )]),
        ),
        BTreeMap::new(),
    );
    let mut touch = BlockTouchSet::default();
    touch.direct_pools.insert(pool);
    let clock = VirtualClock::new(1_798_600_012_000);
    let (_out, snap1) = engine
        .apply_block_update(
            &BlockPricingInput {
                header: hdr1,
                next_base_fee_wei: 1_000_000_000,
                touch_set: touch,
                force_refresh_keys: vec![],
                disabled_edge_ids: BTreeSet::new(),
                amount_in_overrides: BTreeMap::new(),
            },
            &MissingSpentQuoter,
            &clock,
        )
        .expect("apply_block_update P1-01");
    assert_eq!(
        engine.row("edge-indet").map(|r| r.status),
        Some(EffectiveMidStatus::QuoteFailed),
        "P1-01: missing amount_spent_raw MUST reject quote as QuoteFailed"
    );
    assert!(!snap1.quote_overlay.quotes.contains_key("edge-indet"));
    assert!(snap1.quote_overlay.disabled_edge_ids.contains("edge-indet"));
    assert!(snap1.quote_overlay.removed_edge_ids.contains("edge-indet"));

    // 2. PinnedRevmExecutor + RevmSingleLegQuoter MUST return explicit Err when token_out balanceOf reverts!
    use mev_core::pricing::PinnedAccountState;
    struct BrokenBalanceOutProvider {
        header: BlockHeaderSummary,
        accounts: BTreeMap<Address, PinnedAccountState>,
    }
    impl PinnedStateProvider for BrokenBalanceOutProvider {
        fn block_number(&self) -> u64 {
            self.header.number
        }
        fn block_header(&self) -> Result<BlockHeaderSummary, PricingStateError> {
            Ok(self.header.clone())
        }
        fn revm_block_context(&self) -> Result<mev_selector_vm::runtime::RevmBlockContext, PricingStateError> {
            Ok(mev_selector_vm::runtime::RevmBlockContext {
                number: self.header.number,
                timestamp: self.header.timestamp_sec,
                gas_limit: self.header.gas_limit,
                basefee: self.header.base_fee_per_gas_wei as u64,
                coinbase: Address::ZERO,
                prevrandao: B256::ZERO,
                spec_id: mev_selector_vm::runtime::RevmBlockContext::mainnet_spec_for_timestamp(
                    self.header.timestamp_sec,
                ),
            })
        }
        fn read_account(&self, address: Address) -> Result<Option<PinnedAccountState>, PricingStateError> {
            Ok(self.accounts.get(&address).cloned())
        }
        fn read_bytecode(&self, code_hash: B256) -> Result<Option<Vec<u8>>, PricingStateError> {
            for a in self.accounts.values() {
                if a.code_hash == code_hash {
                    return Ok(a.code.clone());
                }
            }
            Ok(None)
        }
        fn read_storage(&self, _address: Address, _slot: U256) -> Result<U256, PricingStateError> {
            Ok(U256::ZERO)
        }
        fn read_block_hash(&self, _number: u64) -> Result<B256, PricingStateError> {
            Ok(self.header.hash)
        }
    }

    let executor = Address::repeat_byte(0x91);
    let broken_token_out = Address::repeat_byte(0x92);
    // STOP bytecode for executor (succeeds with 0 revert)
    let exec_code = vec![0x00u8];
    // REVERT(0, 0) bytecode for broken_token_out (balanceOf always reverts!)
    let revert_code = vec![0x60u8, 0x00, 0x60, 0x00, 0xfd];
    let provider = BrokenBalanceOutProvider {
        header: hdr0,
        accounts: BTreeMap::from([
            (
                executor,
                PinnedAccountState {
                    nonce: 0,
                    balance: U256::from(10_000_000_000_000_000_000u128),
                    code_hash: keccak256(&exec_code),
                    code: Some(exec_code),
                },
            ),
            (
                broken_token_out,
                PinnedAccountState {
                    nonce: 0,
                    balance: U256::ZERO,
                    code_hash: keccak256(&revert_code),
                    code: Some(revert_code),
                },
            ),
        ]),
    };

    let revm_quoter = RevmSingleLegQuoter {
        provider,
        executor_vm: PinnedRevmExecutor::default(),
        executor,
        caller: None,
        gas_limit: Some(500_000),
        build_calldata: |_req| Ok(vec![]),
    };
    let err = revm_quoter
        .probe_edge(
            &EdgeProbeRequest {
                edge_id: "edge-broken-bal".into(),
                instance_key: "inst-broken".into(),
                pool_address: pool,
                token_in: Address::ZERO, // native ETH input
                token_out: broken_token_out,
                amount_in_raw: U256::from(1_000u64),
                block_number: 400,
                block_hash: B256::repeat_byte(0x40),
            },
            &clock,
        )
        .expect_err("P1-01: reverting ERC-20 balanceOf MUST propagate explicit Err, NEVER substitute 0");
    assert!(
        err.contains("balanceOf") || err.contains("indeterminate"),
        "expected balanceOf/indeterminate error, got: {err}"
    );
}

// ─── Upgrade U1 Hard L0 Gates (U1-G1 .. U1-G5) ────────────────────────────────

/// U1-G1 (`26697968` Pass-2 PEJAK Non-Downgrade):
/// Cold start Pass 1 -> startup filter -> Pass 2 same-block rebuild with BOTH:
/// - short 2-hop dust path `WETH -> AAVE -> PEJAK (266.598754 PEJAK = 266_598_754)`
/// - 4-hop valid path `WETH -> USDC -> MID -> USDT -> PEJAK (16,269,147 PEJAK = 16_269_147_000_000)`
///
/// Proves Pass 2 probes `PEJAK -> USDT` with `16,269,147` (NEVER downgrading to `266.598754`!),
/// does NOT cascade surviving Pass-1 edges, and also enforces non-repeating-token cycle exclusion.
#[test]
fn u1_g1_26697968_pass2_pejak_non_downgrade() {
    use std::sync::Mutex;

    let weth: Address = WETH.parse().expect("weth");
    let aave: Address = AAVE.parse().expect("aave");
    let usdc: Address = USDC.parse().expect("usdc");
    let usdt: Address = USDT.parse().expect("usdt");
    let mid = Address::repeat_byte(0x55);
    let pejak = Address::repeat_byte(0x77);
    let cycle_b = Address::repeat_byte(0x88);

    let p1 = Address::repeat_byte(0x11);
    let p2 = Address::repeat_byte(0x12);
    let p3 = Address::repeat_byte(0x13);
    let p4 = Address::repeat_byte(0x14);
    let p5 = Address::repeat_byte(0x15);
    let p6 = Address::repeat_byte(0x16);
    let p7 = Address::repeat_byte(0x17);
    let p8 = Address::repeat_byte(0x18);
    let p9 = Address::repeat_byte(0x19);
    let p10 = Address::repeat_byte(0x1a);
    let p11 = Address::repeat_byte(0x1b);

    let pejak_dust = U256::from(266_598_754u64); // 266.598754 PEJAK (6 dec)
    let pejak_real = U256::from(16_269_147_000_000u64); // 16,269,147 PEJAK (6 dec)
    let weth_ref = U256::from(20_000_000_000_000_000u128); // 0.02 WETH

    let topo = StaticTopology::build(
        1,
        "u1-g1-26697968-pejak",
        B256::repeat_byte(0x68),
        vec![
            // Short 2-hop dust path: WETH -> AAVE -> PEJAK (266.598754)
            make_topology_edge("weth-aave", p1, weth, aave, "1:p1"),
            make_topology_edge("aave-pejak-dust", p2, aave, pejak, "1:p2"),
            // 4-hop valid path: WETH -> USDC -> MID -> USDT -> PEJAK (16,269,147)
            make_topology_edge("weth-usdc", p3, weth, usdc, "1:p3"),
            make_topology_edge("usdc-mid", p4, usdc, mid, "1:p4"),
            make_topology_edge("mid-usdt", p5, mid, usdt, "1:p5"),
            make_topology_edge("usdt-pejak-real", p6, usdt, pejak, "1:p6"),
            // Outbound PEJAK edges
            make_topology_edge("pejak-usdt", p7, pejak, usdt, "1:p7"),
            make_topology_edge("pejak-weth", p8, pejak, weth, "1:p8"),
            // Bad edge filtered out between Pass 1 and Pass 2
            make_topology_edge("bad-filter-edge", p9, weth, mid, "1:p9"),
            // Cyclic non-simple trap: WETH -> AAVE -> cycle_b -> AAVE (MUST NOT inflate ref_amount[AAVE]!)
            make_topology_edge("aave-cycleb", p10, aave, cycle_b, "1:p10"),
            make_topology_edge("cycleb-aave", p11, cycle_b, aave, "1:p11"),
        ],
    );

    let hdr_prev = BlockHeaderSummary {
        number: 26_697_967,
        hash: B256::repeat_byte(0x67),
        parent_hash: B256::repeat_byte(0x66),
        timestamp_sec: 1_798_100_000,
        base_fee_per_gas_wei: 1_000_000_000,
        gas_limit: 36_000_000,
        gas_used: 18_000_000,
        slot: None,
    };
    let hdr_26697968 = BlockHeaderSummary {
        number: 26_697_968,
        hash: B256::repeat_byte(0x68),
        parent_hash: hdr_prev.hash,
        timestamp_sec: 1_798_100_012,
        base_fee_per_gas_wei: 1_000_000_000,
        gas_limit: 36_000_000,
        gas_used: 18_000_000,
        slot: None,
    };

    let init_snap = initial_snapshot_for(Arc::clone(&topo), &hdr_prev, BTreeMap::new());
    let mut engine = L0PricingEngine::new(
        L0PricingConfig {
            offload_to_bulk_pool: false,
            ..L0PricingConfig::default()
        },
        EXPECTED_STAGE0_CONTINUATION_IDENTITY.to_string(),
        B256::repeat_byte(0x01),
        init_snap,
        BTreeMap::new(),
    );
    let clock = VirtualClock::new(1_798_100_012_000);

    struct RecordingPejakQuoter {
        probed: Mutex<Vec<(String, U256)>>,
        fail_pejak_usdt_in_pass1: bool,
        pejak_dust: U256,
        pejak_real: U256,
        weth_ref: U256,
    }
    impl L0EdgeQuoter for RecordingPejakQuoter {
        fn probe_edge(
            &self,
            req: &EdgeProbeRequest,
            _clock: &dyn RuntimeClock,
        ) -> Result<EdgeProbeResult, String> {
            self.probed
                .lock()
                .expect("lock")
                .push((req.edge_id.clone(), req.amount_in_raw));
            let out = match req.edge_id.as_str() {
                "weth-aave" => {
                    assert_eq!(req.amount_in_raw, self.weth_ref);
                    U256::from(100_000_000_000_000_000u128) // 0.1 AAVE
                }
                "aave-pejak-dust" => self.pejak_dust,
                "weth-usdc" => {
                    assert_eq!(req.amount_in_raw, self.weth_ref);
                    U256::from(60_000_000u64) // 60 USDC
                }
                "usdc-mid" => U256::from(60_000_000u64),
                "mid-usdt" => U256::from(60_000_000u64),
                "usdt-pejak-real" => self.pejak_real,
                "pejak-usdt" => {
                    if self.fail_pejak_usdt_in_pass1 {
                        return Err("transient pass1 miss".to_string());
                    }
                    // Output proportional to probe size so we can verify exact input used.
                    U256::from(59_000_000u64)
                }
                "pejak-weth" => U256::from(19_500_000_000_000_000u128),
                "bad-filter-edge" => U256::from(1_000_000u64),
                "aave-cycleb" => U256::from(50_000_000u64),
                "cycleb-aave" => U256::from(999_000_000_000_000_000_000u128), // huge cyclic trap!
                other => return Err(format!("unexpected edge {other}")),
            };
            Ok(EdgeProbeResult {
                amount_in_raw: req.amount_in_raw,
                amount_out_raw: Some(out),
                amount_spent_raw: Some(req.amount_in_raw),
                evm_revert_observed: false,
                unsupported: false,
                disable_for_run: false,
                gas_used: 0,
            })
        }
    }

    // Pass 1: Cold start with transient failure on `pejak-usdt` (matching Pass-2 retry) AND
    // full `pejak-weth` priced at 16,269,147!
    let pass1_quoter = RecordingPejakQuoter {
        probed: Mutex::new(Vec::new()),
        fail_pejak_usdt_in_pass1: true,
        pejak_dust,
        pejak_real,
        weth_ref,
    };
    let (_out1, snap1) = engine
        .run_cold_start_multi_hop_pricing(&hdr_26697968, 1_000_000_000, &pass1_quoter, &clock, 4)
        .expect("Pass 1 cold start");

    assert_eq!(
        engine.ref_amount(&pejak),
        Some(pejak_real),
        "Pass 1 MUST upgrade PEJAK ref_amount to global max 16,269,147 (not 266.598754)"
    );
    assert_eq!(
        engine.ref_amount(&aave),
        Some(U256::from(100_000_000_000_000_000u128)),
        "non-repeating-token rule: cyclic WETH->AAVE->cycle_b->AAVE MUST NOT inflate ref_amount[AAVE]!"
    );
    assert_eq!(
        snap1.quote_overlay.quotes.get("pejak-weth").map(|q| q.amount_in_raw),
        Some(pejak_real),
        "Pass 1 PEJAK->WETH must settle at upgraded 16,269,147"
    );

    // Pass 2: Startup execution filter disables `bad-filter-edge` and schedules `pejak-usdt` for
    // Pass-2 same-block rebuild reusing surviving Pass-1 quotes (`canReuse=true`, non-cascading!).
    let pass2_quoter = RecordingPejakQuoter {
        probed: Mutex::new(Vec::new()),
        fail_pejak_usdt_in_pass1: false,
        pejak_dust,
        pejak_real,
        weth_ref,
    };
    let filtered_disabled = BTreeSet::from(["bad-filter-edge".to_string()]);
    let reprobe_edges = BTreeSet::from(["pejak-usdt".to_string()]);
    let (out2, snap2) = engine
        .run_cold_start_pass2_rebuild(
            &hdr_26697968,
            1_000_000_000,
            &filtered_disabled,
            &reprobe_edges,
            &pass2_quoter,
            &clock,
            4,
        )
        .expect("Pass 2 same-block rebuild");

    let pass2_probes = pass2_quoter.probed.lock().expect("lock").clone();
    assert_eq!(
        pass2_probes,
        vec![("pejak-usdt".to_string(), pejak_real)],
        "U1-G1: Pass 2 MUST probe ONLY pejak-usdt and strictly at 16,269,147 (NEVER 266.598754!)"
    );
    assert_eq!(out2.total_probed_edges, 1, "Pass 2 must NOT cascade surviving Pass-1 edges");
    assert_eq!(engine.ref_amount(&pejak), Some(pejak_real));
    assert_eq!(
        snap2.quote_overlay.quotes.get("pejak-usdt").map(|q| q.amount_in_raw),
        Some(pejak_real),
        "U1-G1: Pass 2 admitted quote for pejak-usdt MUST record amount_in = 16,269,147"
    );
    assert!(snap2.quote_overlay.disabled_edge_ids.contains("bad-filter-edge"));
    assert!(!snap2.quote_overlay.quotes.contains_key("bad-filter-edge"));
}

/// U1-G2 (`26708589` Large-Amount Revert Non-Fallback):
/// `PEJAK -> USDT` reverting (or <99% partial-filling) at `16,306,315 PEJAK` MUST stay
/// failed/disabled and NEVER fall back to or recover a prior micro-amount (`266.60 PEJAK`) quote,
/// AND unlinked non-WETH edges with no `ref_amount` MUST fail closed (`MissingValuation`), NEVER
/// receiving raw `0.02e18` WETH integer.
#[test]
fn u1_g2_26708589_large_amount_revert_non_fallback() {
    use std::sync::Mutex;

    let weth: Address = WETH.parse().expect("weth");
    let aave: Address = AAVE.parse().expect("aave");
    let usdc: Address = USDC.parse().expect("usdc");
    let usdt: Address = USDT.parse().expect("usdt");
    let mid = Address::repeat_byte(0x56);
    let pejak = Address::repeat_byte(0x78);
    let orphan_tok = Address::repeat_byte(0x99);

    let pejak_micro = U256::from(266_600_000u64); // 266.60 PEJAK
    let pejak_large = U256::from(16_306_315_000_000u64); // 16,306,315 PEJAK
    let pool_pejak_usdt = Address::repeat_byte(0x27);
    let pool_orphan = Address::repeat_byte(0x29);

    let topo = StaticTopology::build(
        1,
        "u1-g2-26708589-revert",
        B256::repeat_byte(0x89),
        vec![
            make_topology_edge("weth-aave", Address::repeat_byte(0x21), weth, aave, "1:p21"),
            make_topology_edge("aave-pejak-micro", Address::repeat_byte(0x22), aave, pejak, "1:p22"),
            make_topology_edge("weth-usdc", Address::repeat_byte(0x23), weth, usdc, "1:p23"),
            make_topology_edge("usdc-mid", Address::repeat_byte(0x24), usdc, mid, "1:p24"),
            make_topology_edge("mid-usdt", Address::repeat_byte(0x25), mid, usdt, "1:p25"),
            make_topology_edge("usdt-pejak-large", Address::repeat_byte(0x26), usdt, pejak, "1:p26"),
            make_topology_edge("pejak-usdt", pool_pejak_usdt, pejak, usdt, "1:p27"),
            make_topology_edge("orphan-weth", pool_orphan, orphan_tok, weth, "1:p29"),
        ],
    );

    let hdr0 = BlockHeaderSummary {
        number: 26_708_588,
        hash: B256::repeat_byte(0x88),
        parent_hash: B256::repeat_byte(0x87),
        timestamp_sec: 1_798_200_000,
        base_fee_per_gas_wei: 1_000_000_000,
        gas_limit: 36_000_000,
        gas_used: 18_000_000,
        slot: None,
    };
    let hdr_26708589 = BlockHeaderSummary {
        number: 26_708_589,
        hash: B256::repeat_byte(0x89),
        parent_hash: hdr0.hash,
        timestamp_sec: 1_798_200_012,
        ..hdr0.clone()
    };
    let hdr_26708590 = BlockHeaderSummary {
        number: 26_708_590,
        hash: B256::repeat_byte(0x90),
        parent_hash: hdr_26708589.hash,
        timestamp_sec: 1_798_200_024,
        ..hdr0.clone()
    };

    let init_snap = initial_snapshot_for(Arc::clone(&topo), &hdr0, BTreeMap::new());
    let mut engine = L0PricingEngine::new(
        L0PricingConfig {
            offload_to_bulk_pool: false,
            ..L0PricingConfig::default()
        },
        EXPECTED_STAGE0_CONTINUATION_IDENTITY.to_string(),
        B256::repeat_byte(0x02),
        init_snap,
        BTreeMap::new(),
    );
    let clock = VirtualClock::new(1_798_200_012_000);

    // Part A: Cold start where PEJAK->USDT succeeds at micro 266.60 in an early round, THEN
    // reverts with insufficient liquidity when re-probed at upgraded 16,306,315 PEJAK!
    struct RevertAtLargeQuoter {
        partial_fill_mode: bool,
        probed_pejak_usdt_amounts: Mutex<Vec<U256>>,
        orphan_probed: Mutex<bool>,
        pejak_micro: U256,
        pejak_large: U256,
    }
    impl L0EdgeQuoter for RevertAtLargeQuoter {
        fn probe_edge(
            &self,
            req: &EdgeProbeRequest,
            _clock: &dyn RuntimeClock,
        ) -> Result<EdgeProbeResult, String> {
            match req.edge_id.as_str() {
                "weth-aave" => Ok(EdgeProbeResult {
                    amount_in_raw: req.amount_in_raw,
                    amount_out_raw: Some(U256::from(100_000_000_000_000_000u128)),
                    amount_spent_raw: Some(req.amount_in_raw),
                    evm_revert_observed: false,
                    unsupported: false,
                    disable_for_run: false,
                    gas_used: 0,
                }),
                "aave-pejak-micro" => Ok(EdgeProbeResult {
                    amount_in_raw: req.amount_in_raw,
                    amount_out_raw: Some(self.pejak_micro),
                    amount_spent_raw: Some(req.amount_in_raw),
                    evm_revert_observed: false,
                    unsupported: false,
                    disable_for_run: false,
                    gas_used: 0,
                }),
                "weth-usdc" | "usdc-mid" | "mid-usdt" => Ok(EdgeProbeResult {
                    amount_in_raw: req.amount_in_raw,
                    amount_out_raw: Some(U256::from(60_000_000u64)),
                    amount_spent_raw: Some(req.amount_in_raw),
                    evm_revert_observed: false,
                    unsupported: false,
                    disable_for_run: false,
                    gas_used: 0,
                }),
                "usdt-pejak-large" => Ok(EdgeProbeResult {
                    amount_in_raw: req.amount_in_raw,
                    amount_out_raw: Some(self.pejak_large),
                    amount_spent_raw: Some(req.amount_in_raw),
                    evm_revert_observed: false,
                    unsupported: false,
                    disable_for_run: false,
                    gas_used: 0,
                }),
                "pejak-usdt" => {
                    self.probed_pejak_usdt_amounts
                        .lock()
                        .expect("lock")
                        .push(req.amount_in_raw);
                    if req.amount_in_raw <= U256::from(1_000_000_000u64) {
                        // Micro liquidity exists for 266.60 PEJAK -> 0.21 USDT
                        Ok(EdgeProbeResult {
                            amount_in_raw: req.amount_in_raw,
                            amount_out_raw: Some(U256::from(210_324u64)),
                            amount_spent_raw: Some(req.amount_in_raw),
                            evm_revert_observed: false,
                            unsupported: false,
                            disable_for_run: false,
                            gas_used: 0,
                        })
                    } else if self.partial_fill_mode {
                        // 4.36% partial fill at 16,306,315 PEJAK -> MUST reject!
                        let spent = req.amount_in_raw * U256::from(436u64) / U256::from(10_000u64);
                        Ok(EdgeProbeResult {
                            amount_in_raw: req.amount_in_raw,
                            amount_out_raw: Some(U256::from(210_324u64)),
                            amount_spent_raw: Some(spent),
                            evm_revert_observed: false,
                            unsupported: false,
                            disable_for_run: false,
                            gas_used: 0,
                        })
                    } else {
                        // Hard EVM revert (insufficient liquidity) at 16,306,315 PEJAK!
                        Ok(EdgeProbeResult {
                            amount_in_raw: req.amount_in_raw,
                            amount_out_raw: None,
                            amount_spent_raw: None,
                            evm_revert_observed: true,
                            unsupported: false,
                            disable_for_run: false,
                            gas_used: 0,
                        })
                    }
                }
                "orphan-weth" => {
                    *self.orphan_probed.lock().expect("lock") = true;
                    Err("orphan token must NEVER be probed with raw WETH integer!".to_string())
                }
                other => Err(format!("unexpected edge {other}")),
            }
        }
    }

    let quoter_revert = RevertAtLargeQuoter {
        partial_fill_mode: false,
        probed_pejak_usdt_amounts: Mutex::new(Vec::new()),
        orphan_probed: Mutex::new(false),
        pejak_micro,
        pejak_large,
    };
    let (_out, snap) = engine
        .run_cold_start_multi_hop_pricing(&hdr_26708589, 1_000_000_000, &quoter_revert, &clock, 4)
        .expect("cold start 26708589");

    assert_eq!(engine.ref_amount(&pejak), Some(pejak_large));
    assert!(
        !snap.quote_overlay.quotes.contains_key("pejak-usdt"),
        "U1-G2: reverting at 16,306,315 PEJAK MUST evict any prior micro quote!"
    );
    assert!(snap.quote_overlay.disabled_edge_ids.contains("pejak-usdt"));
    let row = engine.row("pejak-usdt").expect("pejak-usdt row");
    assert_eq!(row.status, EffectiveMidStatus::QuoteFailed);
    assert_eq!(row.amount_in, Some(pejak_large));
    assert_eq!(row.amount_out, None);
    assert!(row.evm_revert_observed);
    assert!(
        !*quoter_revert.orphan_probed.lock().expect("lock"),
        "orphan token must never be probed during cold start"
    );

    // Part B: On next block 26708590, touch BOTH `pejak-usdt` (now 4.36% partial fill at
    // 16,306,315 PEJAK) AND `orphan-weth` (no ref_amount, no override):
    // - `pejak-usdt` MUST probe strictly at 16,306,315 PEJAK (never falling back to 266.60) and stay disabled!
    // - `orphan-weth` MUST NOT be probed with raw 0.02e18 and MUST become MissingValuation!
    let quoter_partial = RevertAtLargeQuoter {
        partial_fill_mode: true,
        probed_pejak_usdt_amounts: Mutex::new(Vec::new()),
        orphan_probed: Mutex::new(false),
        pejak_micro,
        pejak_large,
    };
    let mut touch = BlockTouchSet::default();
    touch.direct_pools.insert(pool_pejak_usdt);
    touch.direct_pools.insert(pool_orphan);
    let (_out2, snap2) = engine
        .apply_block_update(
            &BlockPricingInput {
                header: hdr_26708590,
                next_base_fee_wei: 1_000_000_000,
                touch_set: touch,
                force_refresh_keys: vec![],
                disabled_edge_ids: BTreeSet::new(),
                amount_in_overrides: BTreeMap::new(),
            },
            &quoter_partial,
            &clock,
        )
        .expect("block 26708590");

    assert_eq!(
        *quoter_partial.probed_pejak_usdt_amounts.lock().expect("lock"),
        vec![pejak_large],
        "U1-G2: touched pejak-usdt MUST re-probe at 16,306,315 PEJAK (NEVER micro 266.60!)"
    );
    assert!(!snap2.quote_overlay.quotes.contains_key("pejak-usdt"));
    assert!(snap2.quote_overlay.disabled_edge_ids.contains("pejak-usdt"));
    assert_eq!(
        engine.row("pejak-usdt").map(|r| r.status),
        Some(EffectiveMidStatus::QuoteFailed)
    );
    assert!(
        !*quoter_partial.orphan_probed.lock().expect("lock"),
        "U1-G2: unlinked non-WETH edge MUST NEVER be probed with raw WETH integer 0.02e18!"
    );
    assert_eq!(
        engine.row("orphan-weth").map(|r| r.status),
        Some(EffectiveMidStatus::MissingValuation)
    );
    assert!(!snap2.quote_overlay.quotes.contains_key("orphan-weth"));
}

/// U1-G3 (Non-Cascading + Three-Fact Integrity):
/// Upstream change (`WETH -> USDC` 60 -> 75 USDC) updates `ref_amount[USDC]` WITHOUT re-quoting
/// untouched downstream edges (`USDC -> DAI`, `USDC -> WETH`) and WITHOUT altering their stored
/// `(amount_in, amount_out)`; subsequent touch or self-heal force-refresh on a downstream edge
/// immediately picks up the new `ref_amount[USDC] = 75` (zero stale `row.amount_in` pinning!).
#[test]
fn u1_g3_non_cascading_and_three_fact_integrity() {
    use std::sync::Mutex;

    let weth: Address = WETH.parse().expect("weth");
    let usdc: Address = USDC.parse().expect("usdc");
    let dai: Address = DAI.parse().expect("dai");

    let p_weth_usdc = Address::repeat_byte(0x31);
    let p_usdc_dai = Address::repeat_byte(0x32);
    let p_usdc_weth = Address::repeat_byte(0x33);

    let topo = StaticTopology::build(
        1,
        "u1-g3-non-cascading",
        B256::repeat_byte(0x30),
        vec![
            make_topology_edge("weth-usdc", p_weth_usdc, weth, usdc, "1:p31"),
            make_topology_edge("usdc-dai", p_usdc_dai, usdc, dai, "1:p32"),
            make_topology_edge("usdc-weth", p_usdc_weth, usdc, weth, "1:p33"),
        ],
    );

    let mk_hdr = |num: u64, b: u8, pb: u8| BlockHeaderSummary {
        number: num,
        hash: B256::repeat_byte(b),
        parent_hash: B256::repeat_byte(pb),
        timestamp_sec: 1_798_300_000 + num * 12,
        base_fee_per_gas_wei: 1_000_000_000,
        gas_limit: 36_000_000,
        gas_used: 18_000_000,
        slot: None,
    };
    let h0 = mk_hdr(500, 0x50, 0x4f);
    let h1 = mk_hdr(501, 0x51, 0x50);
    let h2 = mk_hdr(502, 0x52, 0x51);
    let h3 = mk_hdr(503, 0x53, 0x52);
    let h4 = mk_hdr(504, 0x54, 0x53);

    let init_snap = initial_snapshot_for(Arc::clone(&topo), &h0, BTreeMap::new());
    let mut engine = L0PricingEngine::new(
        L0PricingConfig {
            offload_to_bulk_pool: false,
            ..L0PricingConfig::default()
        },
        EXPECTED_STAGE0_CONTINUATION_IDENTITY.to_string(),
        B256::repeat_byte(0x03),
        init_snap,
        BTreeMap::new(),
    );
    let clock = VirtualClock::new(1_798_300_500_000);

    struct NonCascadeQuoter {
        weth_to_usdc_out: U256,
        probed: Mutex<Vec<(String, U256)>>,
    }
    impl L0EdgeQuoter for NonCascadeQuoter {
        fn probe_edge(
            &self,
            req: &EdgeProbeRequest,
            _clock: &dyn RuntimeClock,
        ) -> Result<EdgeProbeResult, String> {
            self.probed
                .lock()
                .expect("lock")
                .push((req.edge_id.clone(), req.amount_in_raw));
            let out = match req.edge_id.as_str() {
                "weth-usdc" => self.weth_to_usdc_out,
                // 1 USDC (6 dec) -> 1 DAI (18 dec)
                "usdc-dai" => req.amount_in_raw * U256::from(1_000_000_000_000u64),
                // 60 USDC -> 0.0199 WETH (scaled linearly with probed input)
                "usdc-weth" => {
                    req.amount_in_raw * U256::from(19_900_000_000_000_000u128)
                        / U256::from(60_000_000u64)
                }
                other => return Err(format!("unexpected edge {other}")),
            };
            Ok(EdgeProbeResult {
                amount_in_raw: req.amount_in_raw,
                amount_out_raw: Some(out),
                amount_spent_raw: Some(req.amount_in_raw),
                evm_revert_observed: false,
                unsupported: false,
                disable_for_run: false,
                gas_used: 0,
            })
        }
    }

    let usdc_60 = U256::from(60_000_000u64);
    let usdc_75 = U256::from(75_000_000u64);
    let dai_60 = U256::from(60_000_000_000_000_000_000u128);
    let dai_75 = U256::from(75_000_000_000_000_000_000u128);
    let weth_199 = U256::from(19_900_000_000_000_000u128);

    // Block 501: Cold start at 0.02 WETH -> 60 USDC
    let q_501 = NonCascadeQuoter {
        weth_to_usdc_out: usdc_60,
        probed: Mutex::new(Vec::new()),
    };
    engine
        .run_cold_start_multi_hop_pricing(&h1, 1_000_000_000, &q_501, &clock, 4)
        .expect("cold start 501");
    assert_eq!(engine.ref_amount(&usdc), Some(usdc_60));
    assert_eq!(engine.ref_amount(&dai), Some(dai_60));
    assert_eq!(engine.row("usdc-dai").and_then(|r| r.amount_in), Some(usdc_60));
    assert_eq!(engine.row("usdc-dai").and_then(|r| r.amount_out), Some(dai_60));
    assert_eq!(engine.row("usdc-weth").and_then(|r| r.amount_in), Some(usdc_60));
    assert_eq!(engine.row("usdc-weth").and_then(|r| r.amount_out), Some(weth_199));

    // Block 502: ONLY `weth-usdc` is touched and updates to 75 USDC!
    let q_502 = NonCascadeQuoter {
        weth_to_usdc_out: usdc_75,
        probed: Mutex::new(Vec::new()),
    };
    let mut touch_502 = BlockTouchSet::default();
    touch_502.direct_pools.insert(p_weth_usdc);
    let (out_502, snap_502) = engine
        .apply_block_update(
            &BlockPricingInput {
                header: h2,
                next_base_fee_wei: 1_000_000_000,
                touch_set: touch_502,
                force_refresh_keys: vec![],
                disabled_edge_ids: BTreeSet::new(),
                amount_in_overrides: BTreeMap::new(),
            },
            &q_502,
            &clock,
        )
        .expect("block 502");

    // Non-Cascading + Three-Fact Integrity checks:
    assert_eq!(out_502.repriced_edge_count, 1, "ONLY weth-usdc may be probed on block 502");
    assert_eq!(
        *q_502.probed.lock().expect("lock"),
        vec![("weth-usdc".to_string(), U256::from(20_000_000_000_000_000u128))]
    );
    // Fact 1: ref_amount[USDC] updated to 75 USDC
    assert_eq!(engine.ref_amount(&usdc), Some(usdc_75));
    // Fact 2 & 3: untouched downstream rows & snapshot quotes retain their exact measured (60, 60e18 / 0.0199)
    assert_eq!(engine.row("usdc-dai").and_then(|r| r.amount_in), Some(usdc_60));
    assert_eq!(engine.row("usdc-dai").and_then(|r| r.amount_out), Some(dai_60));
    assert_eq!(
        snap_502.quote_overlay.quotes.get("usdc-dai"),
        Some(&EdgeQuoteEntry {
            amount_in_raw: usdc_60,
            amount_out_raw: dai_60,
        })
    );
    assert_eq!(engine.row("usdc-weth").and_then(|r| r.amount_in), Some(usdc_60));
    assert_eq!(engine.row("usdc-weth").and_then(|r| r.amount_out), Some(weth_199));

    // Block 503: Subsequent touch on `usdc-dai` MUST immediately pick up new ref_amount[USDC] = 75!
    let q_503 = NonCascadeQuoter {
        weth_to_usdc_out: usdc_75,
        probed: Mutex::new(Vec::new()),
    };
    let mut touch_503 = BlockTouchSet::default();
    touch_503.direct_pools.insert(p_usdc_dai);
    let (out_503, snap_503) = engine
        .apply_block_update(
            &BlockPricingInput {
                header: h3,
                next_base_fee_wei: 1_000_000_000,
                touch_set: touch_503,
                force_refresh_keys: vec![],
                disabled_edge_ids: BTreeSet::new(),
                amount_in_overrides: BTreeMap::new(),
            },
            &q_503,
            &clock,
        )
        .expect("block 503");

    assert_eq!(out_503.repriced_edge_count, 1);
    assert_eq!(
        *q_503.probed.lock().expect("lock"),
        vec![("usdc-dai".to_string(), usdc_75)],
        "U1-G3: touched downstream edge MUST pick up new ref_amount[USDC]=75 (NEVER stale 60!)"
    );
    assert_eq!(engine.row("usdc-dai").and_then(|r| r.amount_in), Some(usdc_75));
    assert_eq!(engine.row("usdc-dai").and_then(|r| r.amount_out), Some(dai_75));
    assert_eq!(engine.ref_amount(&dai), Some(dai_75));
    // Still-untouched `usdc-weth` keeps (60, 0.0199)
    assert_eq!(
        snap_503.quote_overlay.quotes.get("usdc-weth"),
        Some(&EdgeQuoteEntry {
            amount_in_raw: usdc_60,
            amount_out_raw: weth_199,
        })
    );

    // Block 504: Self-heal force-refresh on `usdc-weth` (zero logs) also immediately picks up 75 USDC!
    let q_504 = NonCascadeQuoter {
        weth_to_usdc_out: usdc_75,
        probed: Mutex::new(Vec::new()),
    };
    let (out_504, _snap_504) = engine
        .apply_block_update(
            &BlockPricingInput {
                header: h4,
                next_base_fee_wei: 1_000_000_000,
                touch_set: BlockTouchSet::default(),
                force_refresh_keys: vec!["usdc-weth".to_string()],
                disabled_edge_ids: BTreeSet::new(),
                amount_in_overrides: BTreeMap::new(),
            },
            &q_504,
            &clock,
        )
        .expect("block 504 force-refresh");
    assert_eq!(out_504.repriced_edge_count, 1);
    assert_eq!(
        *q_504.probed.lock().expect("lock"),
        vec![("usdc-weth".to_string(), usdc_75)]
    );
}

/// U1-G4 (Stratified Same-Pool Single-Pool Token):
/// `WETH -> T` and `T -> WETH` on the SAME pool A cleanly derives `ref_amount[T]` and quotes
/// `T -> WETH`, while execution-time / atomic-cycle conflict rules (`allow_repeated_pools=false`)
/// remain completely intact.
#[test]
fn u1_g4_stratified_same_pool_single_pool_token() {
    let weth: Address = WETH.parse().expect("weth");
    let token_t = Address::repeat_byte(0x44);
    let pool_a = Address::repeat_byte(0xaa);

    let topo = StaticTopology::build(
        1,
        "u1-g4-same-pool",
        B256::repeat_byte(0x44),
        vec![
            make_topology_edge("weth-t-poolA", pool_a, weth, token_t, "1:pool-a"),
            make_topology_edge("t-weth-poolA", pool_a, token_t, weth, "1:pool-a"),
        ],
    );
    let hdr0 = BlockHeaderSummary {
        number: 600,
        hash: B256::repeat_byte(0x60),
        parent_hash: B256::repeat_byte(0x5f),
        timestamp_sec: 1_798_400_000,
        base_fee_per_gas_wei: 1_000_000_000,
        gas_limit: 36_000_000,
        gas_used: 18_000_000,
        slot: None,
    };
    let hdr1 = BlockHeaderSummary {
        number: 601,
        hash: B256::repeat_byte(0x61),
        parent_hash: hdr0.hash,
        timestamp_sec: 1_798_400_012,
        ..hdr0.clone()
    };

    let init_snap = initial_snapshot_for(Arc::clone(&topo), &hdr0, BTreeMap::new());
    let mut engine = L0PricingEngine::new(
        L0PricingConfig {
            offload_to_bulk_pool: false,
            ..L0PricingConfig::default()
        },
        EXPECTED_STAGE0_CONTINUATION_IDENTITY.to_string(),
        B256::repeat_byte(0x04),
        init_snap,
        BTreeMap::new(),
    );
    let clock = VirtualClock::new(1_798_400_012_000);

    let expected_t_ref = U256::from(1_234_567_000_000u64);
    let expected_weth_back = U256::from(21_000_000_000_000_000u128); // artificially high spread to test cycle conflict guard!

    struct SamePoolQuoter {
        t_out: U256,
        weth_out: U256,
    }
    impl L0EdgeQuoter for SamePoolQuoter {
        fn probe_edge(
            &self,
            req: &EdgeProbeRequest,
            _clock: &dyn RuntimeClock,
        ) -> Result<EdgeProbeResult, String> {
            let out = match req.edge_id.as_str() {
                "weth-t-poolA" => {
                    assert_eq!(req.amount_in_raw, U256::from(20_000_000_000_000_000u128));
                    self.t_out
                }
                "t-weth-poolA" => {
                    assert_eq!(req.amount_in_raw, self.t_out);
                    self.weth_out
                }
                other => return Err(format!("unexpected edge {other}")),
            };
            Ok(EdgeProbeResult {
                amount_in_raw: req.amount_in_raw,
                amount_out_raw: Some(out),
                amount_spent_raw: Some(req.amount_in_raw),
                evm_revert_observed: false,
                unsupported: false,
                disable_for_run: false,
                gas_used: 0,
            })
        }
    }

    let (outcome, snap) = engine
        .run_cold_start_multi_hop_pricing(
            &hdr1,
            1_000_000_000,
            &SamePoolQuoter {
                t_out: expected_t_ref,
                weth_out: expected_weth_back,
            },
            &clock,
            4,
        )
        .expect("U1-G4: single-pool token cold start must succeed");

    assert_eq!(outcome.admitted_quote_count, 2);
    assert_eq!(engine.ref_amount(&token_t), Some(expected_t_ref));
    assert_eq!(
        snap.quote_overlay.quotes.get("t-weth-poolA"),
        Some(&EdgeQuoteEntry {
            amount_in_raw: expected_t_ref,
            amount_out_raw: expected_weth_back,
        })
    );
    assert!(snap.quote_overlay.token_to_weth_ratios.contains_key(&token_t));

    // Stratified policy verification: atomic-cycle enumeration (`allow_repeated_pools = false`)
    // MUST STILL reject the same-pool 2-hop cycle `weth-t-poolA -> t-weth-poolA`!
    let enum_table =
        UnifiedEnumTable::from_block_snapshot(&snap, weth, true).expect("build enum table");
    let weth_id = enum_table.token_id(&weth).expect("weth id");
    let enum_res = UnifiedEnumKernel::enumerate(
        &enum_table,
        UnifiedEnumQuery {
            mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
            funding_tokens: &[weth_id],
            funding_empty: false,
            min_spread_bps: 10.0,
            max_hops: 4,
            allow_repeated_pools: false,
            allow_repeated_tokens: false,
            allow_protocol_repeats: true,
            prefix_pruning_enabled: true,
            max_prefix_drawdown_bps: 500.0,
            max_results: Some(16),
            threads: 1,
            memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
            deadline_at_ms: f64::INFINITY,
            cancel_flag: None,
            clock: None,
        },
    )
    .expect("enumerate");
    assert!(
        enum_res.cycles.is_empty(),
        "U1-G4: stratified same-pool policy MUST keep atomic-cycle same-pool conflict exclusion intact!"
    );
}

/// U1-G5 (`0.02 WETH` Frozen Default + Reorg Rollback of `token_ref_amounts`):
/// Verifies `DEFAULT_EFFECTIVE_WETH_INPUT_WEI`, `DEFAULT_REFERENCE_WETH_INPUT_WEI`, and
/// `L0PricingConfig::default()` are permanently frozen at `0.02 WETH` (`20_000_000_000_000_000`),
/// initial `token_ref_amounts` contains `WETH -> 0.02 WETH` and `Address::ZERO -> 0.02 ETH`,
/// and `restore_snapshot_for_parent` restores `token_ref_amounts` cleanly across BOTH history
/// unwind (Case 1) and ring-buffer snapshot rebuild (Case 2)!
#[test]
fn u1_g5_default_0_02_weth_and_reorg_rollback_token_ref_amounts() {
    use mev_core::pricing::{DEFAULT_EFFECTIVE_WETH_INPUT_WEI, DEFAULT_REFERENCE_WETH_INPUT_WEI};
    use std::sync::Mutex;

    const FROZEN_0_02_WETH: u128 = 20_000_000_000_000_000;
    assert_eq!(DEFAULT_EFFECTIVE_WETH_INPUT_WEI, FROZEN_0_02_WETH);
    assert_eq!(DEFAULT_REFERENCE_WETH_INPUT_WEI, FROZEN_0_02_WETH);
    assert_eq!(
        L0PricingConfig::default().reference_weth_input,
        U256::from(FROZEN_0_02_WETH)
    );

    let weth: Address = WETH.parse().expect("weth");
    let usdc: Address = USDC.parse().expect("usdc");
    let p_in = Address::repeat_byte(0x91);
    let p_out = Address::repeat_byte(0x92);
    let topo = StaticTopology::build(
        1,
        "u1-g5-reorg-ref",
        B256::repeat_byte(0x90),
        vec![
            make_topology_edge("weth-usdc", p_in, weth, usdc, "1:p91"),
            make_topology_edge("usdc-weth", p_out, usdc, weth, "1:p92"),
        ],
    );

    let mk_hdr = |num: u64, b: u8, pb: u8| BlockHeaderSummary {
        number: num,
        hash: B256::repeat_byte(b),
        parent_hash: B256::repeat_byte(pb),
        timestamp_sec: 1_798_500_000 + num * 12,
        base_fee_per_gas_wei: 1_000_000_000,
        gas_limit: 36_000_000,
        gas_used: 18_000_000,
        slot: None,
    };
    let h99 = mk_hdr(99, 0x09, 0x08);
    let h100 = mk_hdr(100, 0x10, 0x09);
    let h101 = mk_hdr(101, 0x11, 0x10);
    let h102 = mk_hdr(102, 0x12, 0x11);
    let h102_fork = mk_hdr(102, 0x22, 0x11);

    let init_snap = initial_snapshot_for(Arc::clone(&topo), &h99, BTreeMap::new());
    let mut engine = L0PricingEngine::new(
        L0PricingConfig {
            offload_to_bulk_pool: false,
            ..L0PricingConfig::default()
        },
        EXPECTED_STAGE0_CONTINUATION_IDENTITY.to_string(),
        B256::repeat_byte(0x05),
        init_snap,
        BTreeMap::new(),
    );

    // Fresh engine initializes WETH and canonical native ETH to 0.02 WETH!
    assert_eq!(engine.ref_amount(&weth), Some(U256::from(FROZEN_0_02_WETH)));
    assert_eq!(
        engine.ref_amount(&Address::ZERO),
        Some(U256::from(FROZEN_0_02_WETH))
    );
    assert_eq!(engine.ref_amount(&usdc), None);

    struct FixedOutQuoter {
        usdc_out: U256,
        last_usdc_weth_in: Mutex<Option<U256>>,
    }
    impl L0EdgeQuoter for FixedOutQuoter {
        fn probe_edge(
            &self,
            req: &EdgeProbeRequest,
            _clock: &dyn RuntimeClock,
        ) -> Result<EdgeProbeResult, String> {
            let out = if req.edge_id == "weth-usdc" {
                self.usdc_out
            } else {
                *self.last_usdc_weth_in.lock().expect("lock") = Some(req.amount_in_raw);
                U256::from(19_900_000_000_000_000u128)
            };
            Ok(EdgeProbeResult {
                amount_in_raw: req.amount_in_raw,
                amount_out_raw: Some(out),
                amount_spent_raw: Some(req.amount_in_raw),
                evm_revert_observed: false,
                unsupported: false,
                disable_for_run: false,
                gas_used: 0,
            })
        }
    }

    let clock = VirtualClock::new(1_798_500_000_000);
    // Block 100 cold start: ref_amount[USDC] = 60M
    engine
        .run_cold_start_multi_hop_pricing(
            &h100,
            1_000_000_000,
            &FixedOutQuoter {
                usdc_out: U256::from(60_000_000u64),
                last_usdc_weth_in: Mutex::new(None),
            },
            &clock,
            4,
        )
        .expect("cold start 100");
    assert_eq!(engine.ref_amount(&usdc), Some(U256::from(60_000_000u64)));

    // Block 101: WETH->USDC changes to 70M
    let mut touch_in = BlockTouchSet::default();
    touch_in.direct_pools.insert(p_in);
    engine
        .apply_block_update(
            &BlockPricingInput {
                header: h101.clone(),
                next_base_fee_wei: 1_000_000_000,
                touch_set: touch_in.clone(),
                force_refresh_keys: vec![],
                disabled_edge_ids: BTreeSet::new(),
                amount_in_overrides: BTreeMap::new(),
            },
            &FixedOutQuoter {
                usdc_out: U256::from(70_000_000u64),
                last_usdc_weth_in: Mutex::new(None),
            },
            &clock,
        )
        .expect("block 101");
    assert_eq!(engine.ref_amount(&usdc), Some(U256::from(70_000_000u64)));

    // Block 102: WETH->USDC changes to 80M
    engine
        .apply_block_update(
            &BlockPricingInput {
                header: h102,
                next_base_fee_wei: 1_000_000_000,
                touch_set: touch_in,
                force_refresh_keys: vec![],
                disabled_edge_ids: BTreeSet::new(),
                amount_in_overrides: BTreeMap::new(),
            },
            &FixedOutQuoter {
                usdc_out: U256::from(80_000_000u64),
                last_usdc_weth_in: Mutex::new(None),
            },
            &clock,
        )
        .expect("block 102");
    assert_eq!(engine.ref_amount(&usdc), Some(U256::from(80_000_000u64)));

    // Rollback to parent 101 via `restore_snapshot_for_parent`: `token_ref_amounts[USDC]` MUST
    // revert cleanly from 80M -> 70M!
    assert!(engine.restore_snapshot_for_parent(h101.hash));
    assert_eq!(engine.current_snapshot().block_hash, h101.hash);
    assert_eq!(
        engine.ref_amount(&usdc),
        Some(U256::from(70_000_000u64)),
        "U1-G5: restore_snapshot_for_parent MUST restore token_ref_amounts[USDC] to 70M!"
    );

    // Apply fork block 102b touching `usdc-weth`: MUST probe with restored 70M (NOT orphaned 80M!)
    let mut touch_out = BlockTouchSet::default();
    touch_out.direct_pools.insert(p_out);
    let q_fork = FixedOutQuoter {
        usdc_out: U256::from(70_000_000u64),
        last_usdc_weth_in: Mutex::new(None),
    };
    engine
        .apply_block_update(
            &BlockPricingInput {
                header: h102_fork,
                next_base_fee_wei: 1_000_000_000,
                touch_set: touch_out,
                force_refresh_keys: vec![],
                disabled_edge_ids: BTreeSet::new(),
                amount_in_overrides: BTreeMap::new(),
            },
            &q_fork,
            &clock,
        )
        .expect("fork 102b");
    assert_eq!(
        *q_fork.last_usdc_weth_in.lock().expect("lock"),
        Some(U256::from(70_000_000u64)),
        "U1-G5: fork block after restore MUST probe with restored 70M ref_amount!"
    );

    // Also verify Case 2 of `restore_snapshot_for_parent` (ring-buffer snapshot rebuild when
    // `history` was cleared by a multi-block live union catch-up):
    let h103 = mk_hdr(103, 0x23, 0x22);
    let h104 = mk_hdr(104, 0x24, 0x23);
    let mut touch_in_104 = BlockTouchSet::default();
    touch_in_104.direct_pools.insert(p_in);
    engine
        .apply_live_union_catchup_block(
            &[h103, h104.clone()],
            &BlockPricingInput {
                header: h104,
                next_base_fee_wei: 1_000_000_000,
                touch_set: touch_in_104,
                force_refresh_keys: vec![],
                disabled_edge_ids: BTreeSet::new(),
                amount_in_overrides: BTreeMap::new(),
            },
            &FixedOutQuoter {
                usdc_out: U256::from(90_000_000u64),
                last_usdc_weth_in: Mutex::new(None),
            },
            &clock,
        )
        .expect("live union catchup 103..104");
    assert_eq!(engine.ref_amount(&usdc), Some(U256::from(90_000_000u64)));

    // Now restore block 100 (outside `history`, served from `recent_snapshots` ring buffer!):
    assert!(engine.restore_snapshot_for_parent(h100.hash));
    assert_eq!(engine.current_snapshot().block_hash, h100.hash);
    assert_eq!(
        engine.ref_amount(&usdc),
        Some(U256::from(60_000_000u64)),
        "U1-G5: restoring block 100 via recent_snapshots MUST restore token_ref_amounts[USDC] to 60M!"
    );
}
