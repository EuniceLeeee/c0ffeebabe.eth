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
    SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP, StaticEdgeRecord, StaticTopology, VirtualClock,
};
use mev_core::pricing::{
    AlchemyRpcMeter, AlchemyWsEventKind, BlockPricingInput, EdgeProbeRequest, EdgeProbeResult,
    EffectiveMidStatus, GzipRpcConfig, L0EdgeQuoter, L0PricingConfig, L0PricingEngine,
    LiveMdbxStateBackend, MAX_DYNAMIC_FORCE_REFRESH_EDGE_IDS, OfflineSqliteStateBackend, OfflineSqliteStateFixture,
    OverlayPublishMode, OverlayStateDb, PinnedRevmExecutor, PinnedStateProvider, PoolStateCache,
    PricingKernelContext, PricingStateError, RevmSingleLegQuoter, RpcErrorCategory, RpcErrorInfo,
    TypedBlockTransaction, TypedEip7702Authorization, TypedEthereumBlockEnvelope,
    classify_rpc_error, eip7702_authorization_sighash, ethereum_block_activity_coverage,
    is_partial_fill_quote_u256, prepare_gzip_json_rpc_body, read_continuation_delta,
    recover_eip7702_authority, resolve_dynamic_force_refresh_inputs, token_to_weth_u256_ratios,
    verify_continuation_directory,
};
use mev_core::touch::BlockTouchSet;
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

const REPO_SRC_ROOT: &str = "/opt/mev-cloud/work/json-all-contlive-r3/listener/src";
const VENUES_DIR: &str =
    "/opt/mev-cloud/work/json-all-contlive-r3/listener/src/searcher/venues/selector-native";
const STAGE0_CONT_DIR: &str =
    "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-b-dryrun/price-continuation";
const PACKAGE_B_SQLITE: &str =
    "/mnt/reth/golden-stage0-state/r20261225-729c7db1/package-b-state-fixture/state-snapshot-26708683-26708787.sqlite";
const RECENT_100B_SQLITE: &str =
    "/mnt/reth/golden-stage0-state/r20261225-729c7db1/recent-100b-logs-fixture/state-snapshot-26711799-26711899.sqlite";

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
            quotes,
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

    // 2. Recompute exact L0 `continuationIdentity` SHA-256 from frozen TS kernel source tree
    //    using `package-b-dryrun/config.json` parameters!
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
    let computed_identity = ctx
        .compute_identity(Path::new(REPO_SRC_ROOT))
        .expect("compute_identity");
    assert_eq!(
        computed_identity, EXPECTED_STAGE0_CONTINUATION_IDENTITY,
        "L0 continuationIdentity SHA-256 must match Stage 0 1:1 exact!"
    );

    // Confirm Ready-only fields & spreadBps (under fixedWethInput) do not alter L0 identity:
    let mut ctx_variant = ctx.clone();
    ctx_variant.spread_bps = Some(999);
    ctx_variant.topology = Some("different-ready-release".to_string());
    ctx_variant.sql_input_fingerprint = None;
    assert_eq!(
        ctx_variant.compute_identity(Path::new(REPO_SRC_ROOT)).expect("variant id"),
        EXPECTED_STAGE0_CONTINUATION_IDENTITY
    );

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
    let catalog = SelectorNativeCatalog::load_from_dir(Path::new(VENUES_DIR))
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
                })
            } else if req.edge_id == EDGE_CURVE_3POOL_DAI_USDC {
                Ok(EdgeProbeResult {
                    amount_in_raw: req.amount_in_raw,
                    amount_out_raw: Some(self.dai_usdc_out),
                    amount_spent_raw: Some(req.amount_in_raw),
                    evm_revert_observed: false,
                    unsupported: false,
                    disable_for_run: false,
                })
            } else if req.edge_id == "edge-native-eth-wrap" {
                Ok(EdgeProbeResult {
                    amount_in_raw: req.amount_in_raw,
                    amount_out_raw: Some(req.amount_in_raw),
                    amount_spent_raw: Some(req.amount_in_raw),
                    evm_revert_observed: false,
                    unsupported: false,
                    disable_for_run: false,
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
                })
            } else {
                Ok(EdgeProbeResult {
                    amount_in_raw: req.amount_in_raw,
                    amount_out_raw: None,
                    amount_spent_raw: None,
                    evm_revert_observed: true,
                    unsupported: false,
                    disable_for_run: true,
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
    assert_eq!(ratios.get(&weth), Some(&(U256::from(1u64), U256::from(1u64))));
    assert_eq!(
        ratios.get(&Address::ZERO),
        Some(&(U256::from(1u64), U256::from(1u64)))
    );
    assert_eq!(
        ratios.get(&usdc),
        Some(&(probed_usdc_to_weth_out, probed_usdc_to_weth_in)),
        "1-hop USDC tokenToWethRatio must equal exact rational (amountOut, amountIn)"
    );
    let (dai_num, dai_den) = ratios[&dai];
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
    let catalog = SelectorNativeCatalog::load_from_dir(Path::new(VENUES_DIR))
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
        snap_h.quote_overlay.quotes[EDGE_UNIV4_WETH_AAVE].amount_out_raw,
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

// ─── Stage 2A.4: Zero-Copy Cutover Performance (< 20 ms on 178,495-edge Topology) ──

#[test]
fn stage2a_4_zero_copy_static_topology_and_cutover_under_20ms() {
    const EDGE_COUNT: usize = 178_495;
    let weth: Address = WETH.parse().expect("weth");
    let usdt: Address = USDT.parse().expect("usdt");
    let clock = VirtualClock::new(1_798_219_000_000);

    let mut edges = Vec::with_capacity(EDGE_COUNT);
    for i in 0..EDGE_COUNT {
        let mut pool_bytes = [0u8; 20];
        pool_bytes[12..20].copy_from_slice(&(i as u64 + 1).to_be_bytes());
        edges.push(StaticEdgeRecord {
            edge_id: format!("edge-{i:06}"),
            instance_key: format!("inst-{i:06}"),
            pool_address: Address::from(pool_bytes),
            token_in: weth,
            token_out: usdt,
            state_resource_key: format!("pool-{i:06}"),
            conflict_resources: vec![format!("pool-{i:06}")],
            is_standby: false,
        });
    }
    let topology = StaticTopology::build(1, "stage2a-perf-l1", B256::ZERO, edges);
    assert_eq!(topology.edges.len(), EDGE_COUNT);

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
    let init_snap = initial_snapshot_for(Arc::clone(&topology), &base_hdr, BTreeMap::new());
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

    struct FastDeterministicQuoter;
    impl L0EdgeQuoter for FastDeterministicQuoter {
        fn probe_edge(
            &self,
            req: &EdgeProbeRequest,
            _clock: &dyn RuntimeClock,
        ) -> Result<EdgeProbeResult, String> {
            Ok(EdgeProbeResult {
                amount_in_raw: req.amount_in_raw,
                amount_out_raw: Some(U256::from(31_500_000u64 + (req.block_number & 0xff))),
                amount_spent_raw: Some(req.amount_in_raw),
                evm_revert_observed: false,
                unsupported: false,
                disable_for_run: false,
            })
        }
    }

    let mut prev_snap = engine.current_snapshot();
    let mut max_cutover_ms = 0.0_f64;

    for step in 1..=10u64 {
        let mut touch = BlockTouchSet::default();
        // Touch 250 real direct pools per block on the 178,495-edge static topology.
        let offset = (step as usize) * 250;
        for edge in topology.edges.iter().skip(offset).take(250) {
            touch.direct_pools.insert(edge.pool_address);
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
                &FastDeterministicQuoter,
                &clock,
            )
            .expect("incremental block cutover");
        let elapsed_ms = started.elapsed().as_secs_f64() * 1_000.0;
        if elapsed_ms > max_cutover_ms {
            max_cutover_ms = elapsed_ms;
        }

        assert_eq!(outcome.repriced_edge_count, 250);
        assert!(outcome.continuation_identity_unchanged);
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
            "Stage 2A.4 perf budget violated: cutover step {step} took {elapsed_ms:.3} ms (>= 20 ms)"
        );
        prev_snap = next_snap;
    }

    eprintln!(
        "[Stage 2A.4 PASS] 178,495-edge StaticTopology Arc::ptr_eq preserved across 10/10 cutovers, \
         max incremental QuoteOverlay + ArcSwap latency = {max_cutover_ms:.3} ms (< 20 ms)"
    );
}
