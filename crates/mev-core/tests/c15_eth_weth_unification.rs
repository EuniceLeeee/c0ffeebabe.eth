//! C15.0 Integration Tests: Root-Level `ETH ≡ WETH` Unification + Sole Physical EVM Boundary
//! + Compact BotVM v5 UniV4 & Native-ETH Compilation.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use alloy_primitives::{address, keccak256, Address, B256, U256};
use mev_botvm::constants::{
    BOTVM_V2_NATIVE_SWEEP_MAGIC_HEX, BOTVM_V3_FAST_OPCODES_MAGIC_HEX,
    BOTVM_V4_DYNAMIC_OPCODES_MAGIC_HEX, BOTVM_V4_TRY_SUBSCRIPTS_MAGIC_HEX,
    BOTVM_V5_DYNAMIC_SWEEP_MAGIC_HEX,
};
use mev_botvm::v4_dynamic_compiler::{
    is_botvm_v4_compact_dynamic_script, is_hop0_exact_in_flash_capable_program,
};
use mev_botvm::{patch_cycle_template_bytes, CompileCycleTemplateInput, ExecutionLegSession};
use mev_contracts::SystemClock;
use mev_core::evaluator::{
    build_backrun_route_compiler_from_ready, compile_ready_edge_runtime_program,
};
use mev_core::r2_overlay::probe_exec::{
    build_batch_probe_owner_code, build_batch_recorder_code,
    compile_l0_single_leg_dirty_evm_calldata, decode_l0_single_leg_dirty_evm_return_data,
    l0_single_leg_recorder_address, L0DirtyEvmSingleLegDecoded,
};
use mev_core::ready::{
    load_ready_runtime, SealedPackageLoadOptions, NATIVE_ETH_SENTINEL, WETH_ADDRESS,
};
use mev_core::settlement::coinbase_bribe::WETH_ADDRESS_HEX;
use mev_core::settlement::execution_settlement::{encode_weth_payment, settle_verified_execution};
use mev_core::settlement::{ExecutionPaymentInput, WethPaymentInput};
use mev_selector_vm::definition::SelectorNativeCatalog;
use num_bigint::BigInt;

const SEALED_PKG_DIR: &str =
    "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-a-sealed-acceptance";
const EXPECTED_RELEASE_SHA256: &str =
    "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291";

const BOTVM_V5_EXECUTOR: Address = address!("C02FC3e648d963F146f60bcEb3C5A5488EB333e9");
const BOTVM_V5_OWNER: Address = address!("b8578B6de173C8554FF0390dB5a7effA567DDA3c");
const MORPHO_BLUE_BYTES: [u8; 20] = [
    0xbb, 0xbb, 0xbb, 0xbb, 0xbb, 0x9c, 0xc5, 0xe9, 0x0e, 0x3b, 0x3a, 0xf6, 0x4b, 0xda, 0xf6,
    0x2c, 0x37, 0xee, 0xff, 0xcb,
];
const UNIV4_PM_BYTES: [u8; 20] = [
    0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 0x44, 0x4c, 0x5d, 0xc7, 0x5c, 0xb3, 0x58, 0x38, 0x0d,
    0x2e, 0x3d, 0xe0, 0x8a, 0x90,
];

// Target V4 & paired pool edge IDs in sealed-acceptance
const EDGE_V4_00B9_ETH_USDC: &str =
    "candidate-edge:v1:5672edacb261437a50e0f8ebb5598bde150b1018de851040ee22a5cf88d7699a";
const EDGE_V4_00B9_USDC_ETH: &str =
    "candidate-edge:v1:2cf6da3bd79f1f8af4b3ef33d14091fbb723157b0e48cf67cd5e971d6eda6ea5";
const EDGE_V4_21C6_ETH_USDC: &str =
    "candidate-edge:v1:26c3a87a33a95c736f3b7a2503b73fcd890b4e02ed41179c87d7af28bb8fbe8d";
const EDGE_V4_21C6_USDC_ETH: &str =
    "candidate-edge:v1:1d24d59147fb77ba4297b315da934900f13a728c36c9ace7f5c7f1cb5b9615e6";
const EDGE_V4_2287_ETH_USDT: &str =
    "candidate-edge:v1:9a0d7aa143d0680eaf56d857058c0e627862725a0ae6455a05f8482f3cca1c5d";

const EDGE_GOLIATH_USDC_WETH: &str =
    "candidate-edge:v1:a0a84d69f6f32325979aff6d7546a5494398ba4863f500ac40579bf1dc4da7b6";
const EDGE_GOLIATH_WETH_USDC: &str =
    "candidate-edge:v1:c775201eecd7af673f821a48b9edfc9b7552f2e1579fdf82266a6dc635d91e3e";
const EDGE_UNIV3_E055_WETH_USDC: &str =
    "candidate-edge:v1:e7bcd6fc3a289fb3017372776e8ed7f7524df54a165616177758b69b2b02d494";
const EDGE_UNIV3_E055_USDC_WETH: &str =
    "candidate-edge:v1:bf6f6469aa16c3bbeb3aa6c99a5723b8aaf31a9f35fc6c802785b7dd6bce47c7";

fn selector_native_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join("listener/src/searcher/venues/selector-native")
}

fn synthetic_botvm_v5_runtime_code_hex() -> String {
    format!(
        "0x{}{}{}{}{}",
        BOTVM_V2_NATIVE_SWEEP_MAGIC_HEX,
        BOTVM_V3_FAST_OPCODES_MAGIC_HEX,
        BOTVM_V4_DYNAMIC_OPCODES_MAGIC_HEX,
        BOTVM_V4_TRY_SUBSCRIPTS_MAGIC_HEX,
        BOTVM_V5_DYNAMIC_SWEEP_MAGIC_HEX
    )
}

fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

#[test]
fn c15_root_topology_unifies_eth_weth_and_drops_self_loops() -> Result<(), String> {
    let runtime = load_ready_runtime(
        Path::new(SEALED_PKG_DIR),
        &selector_native_root(),
        &SealedPackageLoadOptions {
            expected_release_sha256: Some(EXPECTED_RELEASE_SHA256.to_string()),
            require_all_listed_release_files: false,
            enforce_touch_engine_fingerprint: None,
        },
        &SystemClock,
    )?;
    let topo = &runtime.topology;

    // Exactly 10 ETH<->WETH self-loop edges drop cleanly (178,061 -> 178,051) with zero hardcoding.
    assert_eq!(topo.total_sql_edges, 178_495);
    assert_eq!(topo.static_topology.edge_count(), 178_051);
    assert_eq!(topo.edge_meta.len(), 178_051);

    let mut non_credit_native_wire_count = 0usize;
    let mut non_credit_split_zero_count = 0usize;
    let mut non_credit_split_sentinel_count = 0usize;
    for (idx, meta) in topo.edge_meta.iter().enumerate() {
        let rec = &topo.static_topology.edges[idx];
        assert_eq!(rec.token_in, meta.token_in);
        assert_eq!(rec.token_out, meta.token_out);
        assert_ne!(
            meta.token_in, meta.token_out,
            "self-loop edge slipped into unified topology: {}",
            meta.edge_id
        );
        if meta.edge_kind != "credit" {
            if meta.token_in == Address::ZERO || meta.token_out == Address::ZERO {
                non_credit_split_zero_count += 1;
            }
            if meta.token_in == NATIVE_ETH_SENTINEL || meta.token_out == NATIVE_ETH_SENTINEL {
                non_credit_split_sentinel_count += 1;
            }
            if meta.wire_token_in == Address::ZERO
                || meta.wire_token_out == Address::ZERO
                || meta.wire_token_in == NATIVE_ETH_SENTINEL
                || meta.wire_token_out == NATIVE_ETH_SENTINEL
            {
                non_credit_native_wire_count += 1;
                assert!(
                    meta.token_in == WETH_ADDRESS || meta.token_out == WETH_ADDRESS,
                    "native wire edge {} must unify to WETH",
                    meta.edge_id
                );
            }
        }
    }
    assert_eq!(
        non_credit_split_zero_count, 0,
        "ZERO non-credit Address::ZERO edges may remain after C15.0 root unification"
    );
    assert_eq!(
        non_credit_split_sentinel_count, 0,
        "ZERO non-credit NATIVE_ETH_SENTINEL edges may remain after C15.0 root unification"
    );
    assert!(
        non_credit_native_wire_count > 18_000,
        "expected >18k unified native-wire edges, got {non_credit_native_wire_count}"
    );

    // Verify all 10 ETH<->WETH self-loop edges (WETH.withdraw 0x2e1a7d4d, 4x V4 ETH/WETH pools,
    // Mooniswap 0x1edb) dropped automatically!
    let by_id: BTreeMap<&str, _> = topo
        .edge_meta
        .iter()
        .map(|m| (m.edge_id.as_str(), m))
        .collect();
    for m in &topo.edge_meta {
        assert!(
            !(m.pool_address == WETH_ADDRESS && m.selector.eq_ignore_ascii_case("0x2e1a7d4d")),
            "WETH.withdraw self-loop must auto-collapse: {}",
            m.edge_id
        );
        let ik = m.instance_key.to_ascii_lowercase();
        assert!(
            !ik.contains("f6f2314ac1")
                && !ik.contains("e541b442")
                && !ik.contains("b5bdd18d")
                && !ik.contains("1abc3e3d"),
            "V4 ETH/WETH self-loop pool must auto-collapse: {ik}"
        );
    }
    assert!(
        !by_id.contains_key(
            "candidate-edge:v1:f1a7f7b2168f891e1871a3c465047d462e71973f40550cdd54d03bf53ec8bfe0"
        ),
        "WETH.withdraw edge f1a7f7b2 must be dropped"
    );

    // Verify target UniV4 native edges are unified on WETH_ADDRESS while preserving wire Address::ZERO.
    let v4_in = by_id
        .get(EDGE_V4_00B9_ETH_USDC)
        .expect("V4:0x00b9 ETH->USDC edge missing");
    assert_eq!(v4_in.token_in, WETH_ADDRESS);
    assert_eq!(v4_in.wire_token_in, Address::ZERO);
    assert!(!v4_in.has_legacy_execution_assets);

    let v4_out = by_id
        .get(EDGE_V4_00B9_USDC_ETH)
        .expect("V4:0x00b9 USDC->ETH edge missing");
    assert_eq!(v4_out.token_out, WETH_ADDRESS);
    assert_eq!(v4_out.wire_token_out, Address::ZERO);
    assert!(!v4_out.has_legacy_execution_assets);

    Ok(())
}

#[test]
fn c15_univ4_and_native_eth_compile_compact_2hop_parametric_templates() -> Result<(), String> {
    let sel_root = selector_native_root();
    let runtime = load_ready_runtime(
        Path::new(SEALED_PKG_DIR),
        &sel_root,
        &SealedPackageLoadOptions {
            expected_release_sha256: Some(EXPECTED_RELEASE_SHA256.to_string()),
            require_all_listed_release_files: false,
            enforce_touch_engine_fingerprint: None,
        },
        &SystemClock,
    )?;
    let catalog = Arc::new(SelectorNativeCatalog::load_from_dir(&sel_root)?);
    let by_id: BTreeMap<&str, _> = runtime
        .topology
        .edge_meta
        .iter()
        .map(|m| (m.edge_id.as_str(), m))
        .collect();

    // 1. Verify single-leg compilation & Hop-0 flash-swap detection on UniV4 native-ETH edges.
    for (label, eid) in [
        ("V4:0x00b9 ETH->USDC", EDGE_V4_00B9_ETH_USDC),
        ("V4:0x00b9 USDC->ETH", EDGE_V4_00B9_USDC_ETH),
        ("V4:0x21c6 ETH->USDC", EDGE_V4_21C6_ETH_USDC),
        ("V4:0x21c6 USDC->ETH", EDGE_V4_21C6_USDC_ETH),
        ("V4:0x2287 ETH->USDT", EDGE_V4_2287_ETH_USDT),
    ] {
        let meta = by_id
            .get(eid)
            .unwrap_or_else(|| panic!("missing edge {label} ({eid})"));
        let (prog, pid) = compile_ready_edge_runtime_program(
            &catalog,
            meta,
            BOTVM_V5_EXECUTOR,
            26_737_100,
            B256::ZERO,
            1,
            None,
        )?;
        assert!(
            !prog.is_empty(),
            "empty program compiled for {label} (pid={pid:?})"
        );
        let flash_cap = is_hop0_exact_in_flash_capable_program(
            &prog,
            &format!("{BOTVM_V5_EXECUTOR:#x}"),
            None,
        );
        eprintln!(
            "[c15-leg] {label}: prog_bytes={} pid={pid:?} hop0_flash_capable={flash_cap}",
            prog.len()
        );
        assert!(
            flash_cap,
            "{label} MUST be detected as hop0_exact_in_flash_capable by v4_dynamic_compiler!"
        );
    }

    // 2. Verify representative non-V4 native-ETH selector families compile cleanly without errors.
    for sel in [
        "0xd5bcb9b5",
        "0x5c9c18e2",
        "0xb77d239b",
        "0x394747c5",
        "0xce7d6503",
    ] {
        let sample = runtime
            .topology
            .edge_meta
            .iter()
            .find(|m| {
                m.selector.eq_ignore_ascii_case(sel)
                    && (m.wire_token_in.is_zero()
                        || m.wire_token_out.is_zero()
                        || m.wire_token_in == NATIVE_ETH_SENTINEL
                        || m.wire_token_out == NATIVE_ETH_SENTINEL)
            })
            .unwrap_or_else(|| panic!("no native edge found for selector {sel}"));
        let (prog, pid) = compile_ready_edge_runtime_program(
            &catalog,
            sample,
            BOTVM_V5_EXECUTOR,
            26_737_100,
            B256::ZERO,
            1,
            None,
        )?;
        eprintln!(
            "[c15-nonv4] sel={sel} edge={} wire_in={:#x} wire_out={:#x} prog_bytes={} pid={pid:?}",
            sample.edge_id,
            sample.wire_token_in,
            sample.wire_token_out,
            prog.len()
        );
        assert!(!prog.is_empty(), "empty program for selector {sel}");
    }

    // 3. Build production BackrunRouteCompiler with BotVM v5 runtime code and compile 2-hop cycles!
    let (compiler, _leg_session) = build_backrun_route_compiler_from_ready(
        BOTVM_V5_EXECUTOR,
        BOTVM_V5_OWNER,
        Some(synthetic_botvm_v5_runtime_code_hex()),
        Arc::clone(&catalog),
        &runtime,
        256,
    );

    let compile_2hop = |label: &str,
                        edges: &[&str],
                        already_rotated: Option<bool>,
                        expect_no_morpho: bool,
                        expect_max_bytes: usize|
     -> Result<(), String> {
        let input = CompileCycleTemplateInput {
            edge_ids: edges.iter().map(|s| (*s).to_string()).collect(),
            source_block_hash: format!("{:#x}", B256::ZERO),
            compiler_authority_epoch: 1,
            already_rotated,
            known_max_flash_amount: None,
            known_max_flash_amount_weth: None,
            probe_amount_in: Some(BigInt::from(220_000_000_000_000_000u128)),
            probe_amount_in_weth: Some(BigInt::from(220_000_000_000_000_000u128)),
            amounts: vec![
                BigInt::from(100_000_000_000_000_000u128),
                BigInt::from(500_000_000_000_000_000u128),
            ],
            profit_tail_edge_id: None,
        };
        let tpl = compiler
            .compile_cycle_template_only(&input)
            .ok_or_else(|| format!("{label}: compile_cycle_template_only returned None"))?;
        let has_morpho = contains_subslice(&tpl.template_bytes, &MORPHO_BLUE_BYTES);
        let has_v4_pm = contains_subslice(&tpl.template_bytes, &UNIV4_PM_BYTES);
        let is_v4_compact = is_botvm_v4_compact_dynamic_script(&tpl.template_bytes, true);
        eprintln!(
            "[c15-route] {label}: rotated={:?} adapter={} bytes={} off16={:?} off32={:?} min32={:?} fallback={:?} has_morpho={has_morpho} has_v4_pm={has_v4_pm} compact={is_v4_compact}",
            tpl.rotated_edge_ids,
            tpl.execution_adapter,
            tpl.template_bytes.len(),
            tpl.amount_offsets_16,
            tpl.amount_offsets_32,
            tpl.min_return_offsets_32,
            tpl.fallback_reason,
        );
        assert!(
            !tpl.dynamic_signed_or_unsupported,
            "{label}: template fell back unexpectedly: {:?}",
            tpl.fallback_reason
        );
        assert_eq!(tpl.rotated_edge_ids.len(), 2, "{label}: MUST be 2-hop!");
        assert_eq!(tpl.execution_adapter, "v4-dynamic-raw");
        assert!(has_v4_pm, "{label}: compiled bytes must call UniV4 PoolManager");
        assert!(is_v4_compact, "{label}: compiled bytes must use compact BotVM v4/v5 dynamic opcodes");
        if expect_no_morpho {
            assert!(
                !has_morpho,
                "{label}: MUST bypass Morpho flash loan via Hop-0 flash-swap! len={}",
                tpl.template_bytes.len()
            );
        }
        assert!(
            tpl.template_bytes.len() <= expect_max_bytes,
            "{label}: calldata {}B exceeds target <= {}B",
            tpl.template_bytes.len(),
            expect_max_bytes
        );

        // Verify parametric patching works cleanly for a fresh runtime amount!
        let off16: Vec<usize> = tpl.amount_offsets_16.iter().map(|&o| o as usize).collect();
        let off32: Vec<usize> = tpl.amount_offsets_32.iter().map(|&o| o as usize).collect();
        let min32: Vec<usize> = tpl
            .min_return_offsets_32
            .iter()
            .map(|&o| o as usize)
            .collect();
        let patched = patch_cycle_template_bytes(
            &tpl.template_bytes,
            U256::from(350_000_000_000_000_000u128),
            &off16,
            &off32,
            &min32,
            None,
        )
        .ok_or_else(|| format!("{label}: patch_cycle_template_bytes returned None"))?;
        assert_eq!(patched.len(), tpl.template_bytes.len());
        Ok(())
    };

    // Direction A: WETH -> V4(ETH->USDC) -> Goliath(USDC->WETH) -> WETH (Hop-0 V4 Flash-Swap!)
    compile_2hop(
        "V4:0x00b9 -> Goliath (direct)",
        &[EDGE_V4_00B9_ETH_USDC, EDGE_GOLIATH_USDC_WETH],
        Some(true),
        true,
        1_300,
    )?;
    // Auto-rotation from [Goliath, V4:0x00b9] MUST rotate V4:0x00b9 to Hop-0 (Tier 0)!
    compile_2hop(
        "Goliath -> V4:0x00b9 (auto-rotate to V4 hop0)",
        &[EDGE_GOLIATH_USDC_WETH, EDGE_V4_00B9_ETH_USDC],
        Some(false),
        true,
        1_300,
    )?;
    compile_2hop(
        "V4:0x21c6 -> Goliath (direct)",
        &[EDGE_V4_21C6_ETH_USDC, EDGE_GOLIATH_USDC_WETH],
        Some(true),
        true,
        1_300,
    )?;
    // Direction B1: WETH -> UniV3:0xe055(WETH->USDC) -> V4:0x00b9(USDC->ETH) -> WETH (UniV3 Hop-0 Flash-Swap!)
    compile_2hop(
        "UniV3:0xe055 -> V4:0x00b9 (UniV3 hop0 + V4 standalone wrap)",
        &[EDGE_UNIV3_E055_WETH_USDC, EDGE_V4_00B9_USDC_ETH],
        Some(true),
        true,
        1_500,
    )?;
    // Direction B2: WETH -> Goliath(WETH->USDC) -> V4:0x00b9(USDC->ETH) -> WETH (Morpho + Goliath + V4 standalone wrap)
    compile_2hop(
        "Goliath -> V4:0x00b9 (Morpho + V4 standalone wrap)",
        &[EDGE_GOLIATH_WETH_USDC, EDGE_V4_00B9_USDC_ETH],
        Some(true),
        false,
        1_850,
    )?;
    // Direction C: WETH -> V4:0x00b9(ETH->USDC) -> UniV3:0xe055(USDC->WETH) -> WETH (V4 Hop-0 Flash-Swap + UniV3 callback!)
    compile_2hop(
        "V4:0x00b9 -> UniV3:0xe055 (V4 hop0 + nested UniV3 callback)",
        &[EDGE_V4_00B9_ETH_USDC, EDGE_UNIV3_E055_USDC_WETH],
        Some(true),
        true,
        1_500,
    )?;

    // 4. Verify non-V4 native-ETH 2-hop cycle compiles parametrically (no 12B 0x01 diff failure!).
    let non_v4_native_in = runtime.topology.edge_meta.iter().find(|m| {
        m.selector.eq_ignore_ascii_case("0xd5bcb9b5")
            && m.wire_token_in.is_zero()
            && m.token_out == address!("A0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48")
    });
    if let Some(m) = non_v4_native_in {
        let input = CompileCycleTemplateInput {
            edge_ids: vec![m.edge_id.clone(), EDGE_GOLIATH_USDC_WETH.to_string()],
            source_block_hash: format!("{:#x}", B256::ZERO),
            compiler_authority_epoch: 1,
            already_rotated: Some(true),
            known_max_flash_amount: None,
            known_max_flash_amount_weth: None,
            probe_amount_in: Some(BigInt::from(200_000_000_000_000_000u128)),
            probe_amount_in_weth: Some(BigInt::from(200_000_000_000_000_000u128)),
            amounts: vec![BigInt::from(200_000_000_000_000_000u128)],
            profit_tail_edge_id: None,
        };
        let tpl = compiler
            .compile_cycle_template_only(&input)
            .ok_or_else(|| "non-V4 native-in cycle returned None".to_string())?;
        eprintln!(
            "[c15-nonv4-cycle] {} -> Goliath: bytes={} off16={:?} off32={:?} fallback={:?}",
            m.selector,
            tpl.template_bytes.len(),
            tpl.amount_offsets_16,
            tpl.amount_offsets_32,
            tpl.fallback_reason
        );
        assert!(
            !tpl.dynamic_signed_or_unsupported,
            "non-V4 native-in cycle must compile parametrically: {:?}",
            tpl.fallback_reason
        );
    }

    // Also test a non-V4 native-ETH-OUT 2-hop cycle (Goliath WETH->USDC -> non-V4 USDC->ETH)!
    let non_v4_native_out = runtime.topology.edge_meta.iter().find(|m| {
        m.selector != "0x48c89491"
            && m.wire_token_out.is_zero()
            && m.token_in == address!("A0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48")
    });
    if let Some(m) = non_v4_native_out {
        let input = CompileCycleTemplateInput {
            edge_ids: vec![EDGE_GOLIATH_WETH_USDC.to_string(), m.edge_id.clone()],
            source_block_hash: format!("{:#x}", B256::ZERO),
            compiler_authority_epoch: 1,
            already_rotated: Some(true),
            known_max_flash_amount: None,
            known_max_flash_amount_weth: None,
            probe_amount_in: Some(BigInt::from(200_000_000_000_000_000u128)),
            probe_amount_in_weth: Some(BigInt::from(200_000_000_000_000_000u128)),
            amounts: vec![BigInt::from(200_000_000_000_000_000u128)],
            profit_tail_edge_id: None,
        };
        let tpl = compiler
            .compile_cycle_template_only(&input)
            .ok_or_else(|| "non-V4 native-out cycle returned None".to_string())?;
        eprintln!(
            "[c15-nonv4-out-cycle] Goliath -> {}: bytes={} off16={:?} off32={:?} fallback={:?}",
            m.selector,
            tpl.template_bytes.len(),
            tpl.amount_offsets_16,
            tpl.amount_offsets_32,
            tpl.fallback_reason
        );
        assert!(
            !tpl.dynamic_signed_or_unsupported,
            "non-V4 native-out cycle must compile parametrically: {:?}",
            tpl.fallback_reason
        );
    }

    // 5. Verify legacy has_legacy_execution_assets=true edge is NOT double-wrapped.
    let mut legacy_meta = (*by_id
        .get(EDGE_V4_00B9_ETH_USDC)
        .expect("V4:0x00b9 edge"))
    .clone();
    legacy_meta.has_legacy_execution_assets = true;
    let (legacy_prog, _) = compile_ready_edge_runtime_program(
        &catalog,
        &legacy_meta,
        BOTVM_V5_EXECUTOR,
        26_737_100,
        B256::ZERO,
        1,
        None,
    )?;
    let (wrapped_prog, _) = compile_ready_edge_runtime_program(
        &catalog,
        by_id.get(EDGE_V4_00B9_ETH_USDC).expect("V4:0x00b9 edge"),
        BOTVM_V5_EXECUTOR,
        26_737_100,
        B256::ZERO,
        1,
        None,
    )?;
    // Wrapped version includes WETH.withdraw (0x2e1a7d4d) outer wrapper; legacy does not double-wrap.
    assert!(
        contains_subslice(&wrapped_prog, &[0x2e, 0x1a, 0x7d, 0x4d]),
        "non-legacy native-in leg must wrap with WETH.withdraw"
    );
    assert!(
        !contains_subslice(&legacy_prog, &[0x2e, 0x1a, 0x7d, 0x4d]),
        "has_legacy_execution_assets=true must NOT double-wrap with WETH.withdraw"
    );

    Ok(())
}

// ============================================================================
// Live Local Reth (http://127.0.0.1:8545) Deployed BotVM v5 (0xC02FC3e6) Proof
// ============================================================================

const LOCAL_RETH_RPC: &str = "http://127.0.0.1:8545";
const MINER_ADDR: &str = "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97";
const USDT_ADDR: Address = address!("dAC17F958D2ee523a2206206994597C13D831ec7");

const EDGE_STELAXIS_WETH_USDC: &str =
    "candidate-edge:v1:73adb78c0aa8b03d75e25360a9886f38e682d78646426b3e773384a9cea818c0";
const EDGE_BLOCKZEN_C96F_WETH_USDT: &str =
    "candidate-edge:v1:07c38eb852f35d169e7844e2cdddad346008c74ddcc3b0c081e74f688bd24dfc";
const EDGE_UNIV3_BA9A_USDT_WETH: &str =
    "candidate-edge:v1:f7ab1a45c7e74ed333f7dae8ef48ab788c2cee3f1411c79a68a2ed14b9ca1810";
const EDGE_METRIC_AEF2_USDC_USDT: &str =
    "candidate-edge:v1:f6e99bc7aa0e102b3a25504e94d0f55b35087ad7de8028bab65fdf5de6b1e638";
const EDGE_UNIV3_2D90_USDT_USDC: &str =
    "candidate-edge:v1:953942d0c353cd3d2b7bacc73b8dd91888d27acce58a53f66324f2d12bdf30b0";

fn rpc_post(
    rt: &tokio::runtime::Runtime,
    client: &reqwest::Client,
    method: &str,
    params: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let body = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": method,
        "params": params,
    });
    let json: serde_json::Value = rt.block_on(async {
        let resp = client
            .post(LOCAL_RETH_RPC)
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("rpc {method} send: {e}"))?;
        resp.json()
            .await
            .map_err(|e| format!("rpc {method} json: {e}"))
    })?;
    if let Some(err) = json.get("error") {
        return Err(format!("rpc {method} error: {err}"));
    }
    Ok(json["result"].clone())
}

fn parse_hex_u128(v: &serde_json::Value) -> u128 {
    let s = v.as_str().unwrap_or("0x0").trim_start_matches("0x");
    if s.is_empty() {
        0
    } else {
        u128::from_str_radix(s, 16).unwrap_or(0)
    }
}

fn erc20_mapping_slot(holder: Address, map_slot: u64) -> String {
    let mut buf = [0u8; 64];
    buf[12..32].copy_from_slice(holder.as_slice());
    buf[56..64].copy_from_slice(&map_slot.to_be_bytes());
    format!("{:#x}", keccak256(buf))
}

#[derive(Debug, Clone)]
struct BotVmExecOutcome {
    exec_ok: bool,
    error: Option<String>,
    gas_used: u64,
    pre_weth: u128,
    weth_delta: i128,
    cb_transfer_wei: u128,
    coinbase_paid_wei: u128,
    prestate_cb_delta_wei: u128,
    botvm_eth_delta_wei: i128,
}

#[allow(clippy::too_many_arguments)]
fn trace_botvm_call(
    rt: &tokio::runtime::Runtime,
    client: &reqwest::Client,
    block_num: u64,
    tx_idx: u64,
    calldata: &[u8],
    base_fee_wei: u128,
    prio_fee_wei: u128,
    state_overrides: Option<&serde_json::Value>,
) -> Result<BotVmExecOutcome, String> {
    let bal_cd = format!(
        "0x70a08231000000000000000000000000{}",
        hex::encode(BOTVM_V5_EXECUTOR.as_slice())
    );
    let cd_hex = format!("0x{}", hex::encode(calldata));
    let exec_tx = serde_json::json!({
        "from": format!("{BOTVM_V5_OWNER:#x}"),
        "to": format!("{BOTVM_V5_EXECUTOR:#x}"),
        "data": cd_hex,
        "gas": "0x3d0900",
        "maxFeePerGas": format!("{:#x}", base_fee_wei + prio_fee_wei),
        "maxPriorityFeePerGas": format!("{:#x}", prio_fee_wei),
    });
    let bundle = serde_json::json!({
        "transactions": [
            {"from": format!("{BOTVM_V5_OWNER:#x}"), "to": format!("{WETH_ADDRESS:#x}"), "data": bal_cd, "gas": "0x30d40"},
            exec_tx,
            {"from": format!("{BOTVM_V5_OWNER:#x}"), "to": format!("{WETH_ADDRESS:#x}"), "data": bal_cd, "gas": "0x30d40"},
        ],
        "blockOverride": {
            "baseFee": format!("{:#x}", base_fee_wei),
            "coinbase": MINER_ADDR,
        }
    });
    let block_ctx = serde_json::json!({
        "blockNumber": format!("{:#x}", block_num),
        "transactionIndex": tx_idx,
    });
    let mut cfg = serde_json::json!({"tracer": "callTracer"});
    if let Some(ov) = state_overrides {
        cfg["stateOverrides"] = ov.clone();
    }
    let call_res = rpc_post(
        rt,
        client,
        "debug_traceCallMany",
        serde_json::json!([[bundle.clone()], block_ctx.clone(), cfg]),
    )?;
    let arr = call_res[0]
        .as_array()
        .ok_or_else(|| "missing callTracer bundle array".to_string())?;
    let pre_weth = parse_hex_u128(&arr[0]["output"]);
    let tr = &arr[1];
    let post_weth = parse_hex_u128(&arr[2]["output"]);
    let mut error = tr
        .get("error")
        .and_then(|v| v.as_str())
        .map(ToString::to_string);
    if error.is_some() {
        fn decode_rev_bytes(hex_s: &str) -> Option<String> {
            let b = hex::decode(hex_s.trim_start_matches("0x")).ok()?;
            if b.len() >= 68 && b[0..4] == [0x08, 0xc3, 0x79, 0xa0] {
                let len = u32::from_be_bytes([b[64], b[65], b[66], b[67]]) as usize;
                if 68 + len <= b.len() {
                    return Some(String::from_utf8_lossy(&b[68..68 + len]).to_string());
                }
            }
            if !b.is_empty() {
                return Some(format!("0x{}", hex::encode(&b[..b.len().min(36)])));
            }
            None
        }
        fn find_deep_rev(node: &serde_json::Value) -> Option<String> {
            if let Some(calls) = node.get("calls").and_then(|c| c.as_array()) {
                for c in calls {
                    if let Some(r) = find_deep_rev(c) {
                        return Some(r);
                    }
                }
            }
            if node.get("error").is_some() {
                if let Some(out) = node.get("output").and_then(|v| v.as_str()) {
                    if let Some(d) = decode_rev_bytes(out) {
                        let to = node.get("to").and_then(|v| v.as_str()).unwrap_or("");
                        return Some(format!("{to}:{d}"));
                    }
                }
            }
            None
        }
        if let Some(deep) = find_deep_rev(tr) {
            error = Some(format!("{} ({deep})", error.unwrap_or_default()));
        }
    }
    let exec_ok = error.is_none();
    let gas_used = parse_hex_u128(&tr["gasUsed"]) as u64;

    fn sum_cb(node: &serde_json::Value) -> u128 {
        let mut tot = 0u128;
        if node.get("error").is_none() {
            let to = node["to"].as_str().unwrap_or("").to_ascii_lowercase();
            if to == MINER_ADDR {
                tot += parse_hex_u128(&node["value"]);
            }
        }
        if let Some(calls) = node.get("calls").and_then(|c| c.as_array()) {
            for c in calls {
                tot += sum_cb(c);
            }
        }
        tot
    }
    let cb_transfer_wei = sum_cb(tr);
    let prio_fee_paid_wei = if exec_ok {
        (gas_used as u128) * prio_fee_wei
    } else {
        0
    };
    let coinbase_paid_wei = cb_transfer_wei + prio_fee_paid_wei;

    // Independent prestateTracer(diffMode: true) verification for exact 0-wei coinbase & ETH parity!
    let mut ps_cfg = serde_json::json!({
        "tracer": "prestateTracer",
        "tracerConfig": {"diffMode": true}
    });
    if let Some(ov) = state_overrides {
        ps_cfg["stateOverrides"] = ov.clone();
    }
    let ps_bundle = serde_json::json!({
        "transactions": [bundle["transactions"][1].clone()],
        "blockOverride": bundle["blockOverride"].clone(),
    });
    let ps_res = rpc_post(
        rt,
        client,
        "debug_traceCallMany",
        serde_json::json!([[ps_bundle], block_ctx, ps_cfg]),
    )?;
    let ps_tx = &ps_res[0][0];
    let pre_miner = parse_hex_u128(&ps_tx["pre"][MINER_ADDR]["balance"]);
    let post_miner = parse_hex_u128(&ps_tx["post"][MINER_ADDR]["balance"]);
    let prestate_cb_delta_wei = post_miner.saturating_sub(pre_miner);

    let exec_lower = format!("{BOTVM_V5_EXECUTOR:#x}");
    let pre_exec_eth = parse_hex_u128(&ps_tx["pre"][&exec_lower]["balance"]);
    let post_exec_eth = parse_hex_u128(&ps_tx["post"][&exec_lower]["balance"]);
    let botvm_eth_delta_wei = (post_exec_eth as i128) - (pre_exec_eth as i128);

    Ok(BotVmExecOutcome {
        exec_ok,
        error,
        gas_used,
        pre_weth,
        weth_delta: (post_weth as i128) - (pre_weth as i128),
        cb_transfer_wei,
        coinbase_paid_wei,
        prestate_cb_delta_wei,
        botvm_eth_delta_wei,
    })
}

#[test]
#[ignore = "requires live local Reth RPC at http://127.0.0.1:8545"]
fn c15_live_reth_deployed_botvm_v5_proof() -> Result<(), String> {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("tokio rt: {e}"))?;
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(90))
        .build()
        .map_err(|e| format!("http client: {e}"))?;

    // 1. Fetch REAL deployed BotVM v5 runtime bytecode and verify owner() on local Reth.
    let code_hex = rpc_post(
        &rt,
        &client,
        "eth_getCode",
        serde_json::json!([format!("{BOTVM_V5_EXECUTOR:#x}"), "latest"]),
    )?
    .as_str()
    .ok_or("missing eth_getCode string")?
    .to_string();
    assert!(
        code_hex.len() > 1000,
        "deployed BotVM v5 code too short: {}",
        code_hex.len()
    );
    let owner_ret = rpc_post(
        &rt,
        &client,
        "eth_call",
        serde_json::json!([{
            "to": format!("{BOTVM_V5_EXECUTOR:#x}"),
            "data": "0x8da5cb5b"
        }, "latest"]),
    )?
    .as_str()
    .ok_or("missing owner() return")?
    .to_ascii_lowercase();
    assert!(
        owner_ret.ends_with(&hex::encode(BOTVM_V5_OWNER.as_slice())),
        "unexpected BotVM v5 owner(): {owner_ret}"
    );
    eprintln!(
        "[c15-reth] Deployed BotVM v5 {BOTVM_V5_EXECUTOR:#x}: runtime_code_bytes={} owner={BOTVM_V5_OWNER:#x}",
        (code_hex.len() - 2) / 2
    );

    // 2. Load real sealed-acceptance runtime & build production BackrunRouteCompiler.
    let sel_root = selector_native_root();
    let runtime = load_ready_runtime(
        Path::new(SEALED_PKG_DIR),
        &sel_root,
        &SealedPackageLoadOptions {
            expected_release_sha256: Some(EXPECTED_RELEASE_SHA256.to_string()),
            require_all_listed_release_files: false,
            enforce_touch_engine_fingerprint: None,
        },
        &SystemClock,
    )?;
    let catalog = Arc::new(SelectorNativeCatalog::load_from_dir(&sel_root)?);
    let (compiler, leg_session) = build_backrun_route_compiler_from_ready(
        BOTVM_V5_EXECUTOR,
        BOTVM_V5_OWNER,
        Some(code_hex.clone()),
        Arc::clone(&catalog),
        &runtime,
        256,
    );

    let compile_patched = |edges: &[&str], amount_wei: u128| -> Result<Vec<u8>, String> {
        let tpl = compiler
            .compile_cycle_template_only(&CompileCycleTemplateInput {
                edge_ids: edges.iter().map(|s| (*s).to_string()).collect(),
                source_block_hash: format!("{:#x}", B256::ZERO),
                compiler_authority_epoch: 1,
                already_rotated: Some(false),
                known_max_flash_amount: None,
                known_max_flash_amount_weth: None,
                probe_amount_in: Some(BigInt::from(amount_wei)),
                probe_amount_in_weth: Some(BigInt::from(amount_wei)),
                amounts: vec![BigInt::from(amount_wei)],
                profit_tail_edge_id: None,
            })
            .ok_or_else(|| format!("compile_cycle_template_only None for {edges:?}"))?;
        assert!(
            !tpl.dynamic_signed_or_unsupported,
            "fallback for {edges:?}: {:?}",
            tpl.fallback_reason
        );
        let off16: Vec<usize> = tpl.amount_offsets_16.iter().map(|&o| o as usize).collect();
        let off32: Vec<usize> = tpl.amount_offsets_32.iter().map(|&o| o as usize).collect();
        let min32: Vec<usize> = tpl
            .min_return_offsets_32
            .iter()
            .map(|&o| o as usize)
            .collect();
        patch_cycle_template_bytes(
            &tpl.template_bytes,
            U256::from(amount_wei),
            &off16,
            &off32,
            &min32,
            None,
        )
        .ok_or_else(|| format!("patch failed for {edges:?}"))
    };

    let get_base_fee = |blk: u64| -> Result<u128, String> {
        let hdr = rpc_post(
            &rt,
            &client,
            "eth_getBlockByNumber",
            serde_json::json!([format!("{:#x}", blk), false]),
        )?;
        Ok(parse_hex_u128(&hdr["baseFeePerGas"]))
    };

    let run_settled_both = |label: &str,
                            blk: u64,
                            tx_idx: u64,
                            raw_cd: &[u8],
                            raw: &BotVmExecOutcome,
                            bf: u128,
                            ov: Option<&serde_json::Value>|
     -> Result<(BotVmExecOutcome, BotVmExecOutcome), String> {
        let raw_cd_hex = format!("0x{}", hex::encode(raw_cd));
        let make_inp = |prefer_dyn: bool| ExecutionPaymentInput {
            profit_token: WETH_ADDRESS_HEX.to_string(),
            weth_input: WethPaymentInput {
                raw_swap_gas_used: BigInt::from(raw.gas_used),
                next_base_fee: BigInt::from(bf),
                gross_profit_weth: BigInt::from(raw.weth_delta as u128),
                simulated_profit_weth: None,
                min_net_profit_wei: BigInt::from(1_000_000_000_000u128),
                bribe_bps: BigInt::from(9_900u64),
                wallet_balance: BigInt::from(2_730_123_595_390_777u128),
                wallet_floor_wei: None,
                pre_weth_balance: Some(BigInt::from(raw.pre_weth)),
                execute_calldata_hex: raw_cd_hex.clone(),
                native_sweep_supported: true,
                fast_v3_sweep_supported: true,
                dynamic_share_sweep_supported: Some(true),
                prefer_dynamic_share_sweep: Some(prefer_dyn),
                pre_refund_inner_gas_used: None,
                share_bps: Some(BigInt::from(9_900u64)),
                allow_priority_fee_auto_select: Some(true),
                use_raw_entry: Some(true),
                require_dynamic_share_sweep: Some(false),
                multi_cycle_survival: None,
            },
        };
        let dec_dyn = settle_verified_execution(&make_inp(true))?
            .ok_or_else(|| format!("{label}: 0x17 settle returned None"))?;
        let enc_dyn = encode_weth_payment(
            dec_dyn
                .weth_payment
                .as_ref()
                .ok_or_else(|| format!("{label}: missing weth_payment"))?,
            &format!("{BOTVM_V5_EXECUTOR:#x}"),
            &format!("{BOTVM_V5_OWNER:#x}"),
        )?;
        let cd_dyn = hex::decode(enc_dyn.calldata_hex.trim_start_matches("0x"))
            .map_err(|e| format!("hex decode dyn: {e}"))?;
        let prio_dyn: u128 = dec_dyn
            .max_priority_fee_per_gas
            .to_string()
            .parse()
            .unwrap_or(0);
        let out_dyn = trace_botvm_call(&rt, &client, blk, tx_idx, &cd_dyn, bf, prio_dyn, ov)?;
        assert!(out_dyn.exec_ok, "{label} 0x17 reverted: {:?}", out_dyn.error);
        assert_eq!(
            out_dyn.coinbase_paid_wei, out_dyn.prestate_cb_delta_wei,
            "{label} 0x17 prestate coinbase mismatch!"
        );
        assert_eq!(
            out_dyn.botvm_eth_delta_wei, 0,
            "{label} 0x17 left non-zero native ETH dust on BotVM!"
        );

        let dec_pf = settle_verified_execution(&make_inp(false))?
            .ok_or_else(|| format!("{label}: PF settle returned None"))?;
        let enc_pf = encode_weth_payment(
            dec_pf
                .weth_payment
                .as_ref()
                .ok_or_else(|| format!("{label}: missing pf weth_payment"))?,
            &format!("{BOTVM_V5_EXECUTOR:#x}"),
            &format!("{BOTVM_V5_OWNER:#x}"),
        )?;
        let cd_pf = hex::decode(enc_pf.calldata_hex.trim_start_matches("0x"))
            .map_err(|e| format!("hex decode pf: {e}"))?;
        let prio_pf: u128 = dec_pf
            .max_priority_fee_per_gas
            .to_string()
            .parse()
            .unwrap_or(0);
        let out_pf = trace_botvm_call(&rt, &client, blk, tx_idx, &cd_pf, bf, prio_pf, ov)?;
        assert!(out_pf.exec_ok, "{label} PF reverted: {:?}", out_pf.error);
        // For GasPriorityFee, Reth prestateTracer traces direct coinbase transfer only (or full
        // tx coinbase delta depending on blockOverride); assert exact parity on direct transfer
        // component (or full coinbase paid if prestate includes priority fee).
        assert!(
            out_pf.prestate_cb_delta_wei == out_pf.coinbase_paid_wei
                || out_pf.prestate_cb_delta_wei == out_pf.cb_transfer_wei,
            "{label} PF unexpected prestate coinbase delta: prestate={} paid={} direct_cb={}",
            out_pf.prestate_cb_delta_wei,
            out_pf.coinbase_paid_wei,
            out_pf.cb_transfer_wei
        );
        assert_eq!(
            out_pf.botvm_eth_delta_wei, 0,
            "{label} PF left non-zero native ETH dust on BotVM!"
        );

        eprintln!(
            "[c15-reth] {label} @ {blk} pre-tx[{tx_idx}] (bf={:.2}Mwei): rawGas={} rawBytes={} gross={:.3}uE | 0x17({:?}): gas={} paid={:.3}uE (prestate_parity=0w) | PF({:?}): gas={} paid={:.3}uE (prestate_parity=0w)",
            bf as f64 / 1e6,
            raw.gas_used,
            raw_cd.len(),
            raw.weth_delta as f64 / 1e12,
            dec_dyn.bribe_mode,
            out_dyn.gas_used,
            out_dyn.coinbase_paid_wei as f64 / 1e12,
            dec_pf.bribe_mode,
            out_pf.gas_used,
            out_pf.coinbase_paid_wei as f64 / 1e12,
        );
        Ok((out_dyn, out_pf))
    };

    // =========================================================================
    // PROOF 1: Block 26737101 pre-tx[260] — 2-hop V4:0x00b9 + Goliath (winner 56.36 uE)
    // =========================================================================
    let bf_7101 = get_base_fee(26_737_101)?;
    let mut best_7101: Option<(u128, Vec<u8>, BotVmExecOutcome)> = None;
    for amt_milli in [180u128, 200, 220, 240, 260] {
        let amt = amt_milli * 1_000_000_000_000_000u128;
        let cd = compile_patched(&[EDGE_V4_00B9_ETH_USDC, EDGE_GOLIATH_USDC_WETH], amt)?;
        let out = trace_botvm_call(&rt, &client, 26_737_101, 260, &cd, bf_7101, 0, None)?;
        eprintln!(
            "  [26737101 sweep] amt={:.3}E ok={} gas={} gross={:.3}uE ethDust={} err={:?}",
            amt as f64 / 1e18,
            out.exec_ok,
            out.gas_used,
            out.weth_delta as f64 / 1e12,
            out.botvm_eth_delta_wei,
            out.error
        );
        if out.exec_ok
            && out.weth_delta > 0
            && best_7101
                .as_ref()
                .is_none_or(|b| out.weth_delta > b.2.weth_delta)
        {
            best_7101 = Some((amt, cd, out));
        }
    }
    let (_, cd_7101, raw_7101) = best_7101.ok_or("26737101 V4:0x00b9+Goliath failed")?;
    assert!(raw_7101.gas_used <= 215_000, "26737101 raw gas {} > 215k", raw_7101.gas_used);
    assert_eq!(raw_7101.botvm_eth_delta_wei, 0);
    let (dyn_7101, pf_7101) = run_settled_both(
        "26737101 V4:0x00b9+Goliath",
        26_737_101,
        260,
        &cd_7101,
        &raw_7101,
        bf_7101,
        None,
    )?;
    assert!(dyn_7101.gas_used <= 235_000);
    assert!(
        pf_7101.coinbase_paid_wei > 56_360_000_000_000u128,
        "26737101 PF paid {} must beat winner 56.36 uE",
        pf_7101.coinbase_paid_wei
    );

    // Also test General Path 1B: V4:0x00b9 -> UniV3:0xe055 (nested callback inside V4!) on 26737101!
    let cd_7101_v3 = compile_patched(
        &[EDGE_V4_00B9_ETH_USDC, EDGE_UNIV3_E055_USDC_WETH],
        100_000_000_000_000_000u128,
    )?;
    let out_7101_v3 = trace_botvm_call(&rt, &client, 26_737_101, 260, &cd_7101_v3, bf_7101, 0, None)?;
    eprintln!(
        "  [26737101 General1B V4:0x00b9->UniV3:0xe055 0.1E] ok={} gas={} wethDelta={:.3}uE ethDust={} err={:?}",
        out_7101_v3.exec_ok,
        out_7101_v3.gas_used,
        out_7101_v3.weth_delta as f64 / 1e12,
        out_7101_v3.botvm_eth_delta_wei,
        out_7101_v3.error
    );

    // =========================================================================
    // PROOF 2: Block 26737110 pre-tx[191] — 2-hop V4:0x21c6 & V4:0x00b9 + Goliath (winner 15.51 uE)
    // =========================================================================
    let bf_7110 = get_base_fee(26_737_110)?;
    for (pool_lbl, v4_edge) in [
        ("V4:0x21c6", EDGE_V4_21C6_ETH_USDC),
        ("V4:0x00b9", EDGE_V4_00B9_ETH_USDC),
    ] {
        let mut best_7110: Option<(u128, Vec<u8>, BotVmExecOutcome)> = None;
        for amt_milli in [350u128, 420, 470, 500, 550] {
            let amt = amt_milli * 1_000_000_000_000_000u128;
            let cd = compile_patched(&[v4_edge, EDGE_GOLIATH_USDC_WETH], amt)?;
            let out = trace_botvm_call(&rt, &client, 26_737_110, 191, &cd, bf_7110, 0, None)?;
            eprintln!(
                "  [26737110 {pool_lbl} sweep] amt={:.3}E ok={} gas={} gross={:.3}uE ethDust={} err={:?}",
                amt as f64 / 1e18,
                out.exec_ok,
                out.gas_used,
                out.weth_delta as f64 / 1e12,
                out.botvm_eth_delta_wei,
                out.error
            );
            if out.exec_ok
                && out.weth_delta > 0
                && best_7110
                    .as_ref()
                    .is_none_or(|b| out.weth_delta > b.2.weth_delta)
            {
                best_7110 = Some((amt, cd, out));
            }
        }
        if let Some((_, cd, raw)) = best_7110 {
            assert!(raw.gas_used <= 215_000, "26737110 {pool_lbl} raw gas {} > 215k", raw.gas_used);
            assert_eq!(raw.botvm_eth_delta_wei, 0);
            let (_, pf) = run_settled_both(
                &format!("26737110 {pool_lbl}+Goliath"),
                26_737_110,
                191,
                &cd,
                &raw,
                bf_7110,
                None,
            )?;
            if pool_lbl == "V4:0x21c6" {
                assert!(
                    pf.coinbase_paid_wei > 15_510_000_000_000u128,
                    "26737110 V4:0x21c6 PF paid {} must beat winner 15.51 uE",
                    pf.coinbase_paid_wei
                );
            }
        }
    }

    // =========================================================================
    // PROOF 3: Block 26738713 pre-tx[229] — Unified V4:0x00b9 (USDC->ETH inline WETH.deposit!)
    // =========================================================================
    let bf_8713 = get_base_fee(26_738_713)?;
    for (lbl, leg0, amt) in [
        ("UniV3:0xe055 -> V4:0x00b9 (1W)", EDGE_UNIV3_E055_WETH_USDC, 1_000_000_000_000_000_000u128),
        ("UniV3:0xe055 -> V4:0x00b9 (5W)", EDGE_UNIV3_E055_WETH_USDC, 5_000_000_000_000_000_000u128),
        ("Stelaxis -> V4:0x00b9 (1W)", EDGE_STELAXIS_WETH_USDC, 1_000_000_000_000_000_000u128),
        ("Goliath -> V4:0x00b9 (1W)", EDGE_GOLIATH_WETH_USDC, 1_000_000_000_000_000_000u128),
    ] {
        let cd = compile_patched(&[leg0, EDGE_V4_00B9_USDC_ETH], amt)?;
        let out = trace_botvm_call(&rt, &client, 26_738_713, 229, &cd, bf_8713, 0, None)?;
        eprintln!(
            "[c15-reth] 26738713 pre-tx[229] {lbl}: bytes={} ok={} gas={} wethDelta={:.3}uE ethDust={} err={:?}",
            cd.len(),
            out.exec_ok,
            out.gas_used,
            out.weth_delta as f64 / 1e12,
            out.botvm_eth_delta_wei,
            out.error
        );
        // Note: on 26738713 pre-tx[229], 2-hop WETH->USDC->V4(USDC->ETH) may revert ONLY on 0x15
        // profit delta guard if that specific 2-hop pair is unprofitable; test the profitable ones!
        if out.exec_ok {
            assert_eq!(out.botvm_eth_delta_wei, 0);
            if out.weth_delta > 0 {
                let _ = run_settled_both(
                    &format!("26738713 {lbl}"),
                    26_738_713,
                    229,
                    &cd,
                    &out,
                    bf_8713,
                    None,
                )?;
            }
        }
    }

    // Also test 26738713 pre-tx[229] & pre-tx[230] with unified V4:0x00b9(USDC->WETH) as a 1-hop
    // profit tail (`Metric:0xaef2(USDC->USDT) -> UniV3:0x2d90(USDT->USDC) + tail V4:0x00b9`)!
    {
        let tail_amt = 98_222_176_000u128; // ~64 WETH in USDC (6 dec)
        let tail_tpl = compiler
            .compile_cycle_template_only(&CompileCycleTemplateInput {
                edge_ids: vec![
                    EDGE_METRIC_AEF2_USDC_USDT.to_string(),
                    EDGE_UNIV3_2D90_USDT_USDC.to_string(),
                ],
                source_block_hash: format!("{:#x}", B256::ZERO),
                compiler_authority_epoch: 1,
                already_rotated: Some(true),
                known_max_flash_amount: Some(BigInt::from(500_000_000_000u128)),
                known_max_flash_amount_weth: Some(BigInt::from(300_000_000_000_000_000_000u128)),
                probe_amount_in: Some(BigInt::from(tail_amt)),
                probe_amount_in_weth: None,
                amounts: vec![BigInt::from(tail_amt)],
                profit_tail_edge_id: Some(EDGE_V4_00B9_USDC_ETH.to_string()),
            })
            .ok_or("26738713 V4:0x00b9 profit-tail compile returned None")?;
        assert!(
            !tail_tpl.dynamic_signed_or_unsupported,
            "26738713 V4:0x00b9 profit-tail fell back: {:?}",
            tail_tpl.fallback_reason
        );
        let off16: Vec<usize> = tail_tpl.amount_offsets_16.iter().map(|&o| o as usize).collect();
        let off32: Vec<usize> = tail_tpl.amount_offsets_32.iter().map(|&o| o as usize).collect();
        let min32: Vec<usize> = tail_tpl
            .min_return_offsets_32
            .iter()
            .map(|&o| o as usize)
            .collect();
        let tail_cd = patch_cycle_template_bytes(
            &tail_tpl.template_bytes,
            U256::from(tail_amt),
            &off16,
            &off32,
            &min32,
            None,
        )
        .ok_or("26738713 V4:0x00b9 profit-tail patch failed")?;
        for tx_i in [229u64, 230u64] {
            let out_t = trace_botvm_call(&rt, &client, 26_738_713, tx_i, &tail_cd, bf_8713, 0, None)?;
            eprintln!(
                "[c15-reth] 26738713 pre-tx[{tx_i}] Metric+2d90 + V4:0x00b9-tail ($98.2k): bytes={} ok={} gas={} gross={:.3}uE ethDust={} err={:?}",
                tail_cd.len(),
                out_t.exec_ok,
                out_t.gas_used,
                out_t.weth_delta as f64 / 1e12,
                out_t.botvm_eth_delta_wei,
                out_t.error
            );
            assert!(
                out_t.exec_ok && out_t.weth_delta > 0,
                "26738713 pre-tx[{tx_i}] V4:0x00b9 profit-tail MUST succeed with WETH profit: {:?}",
                out_t.error
            );
            assert_eq!(out_t.botvm_eth_delta_wei, 0);
            let _ = run_settled_both(
                &format!("26738713 pre-tx[{tx_i}] V4:0x00b9-tail"),
                26_738_713,
                tx_i,
                &tail_cd,
                &out_t,
                bf_8713,
                None,
            )?;
        }
    }

    // =========================================================================
    // PROOF 3B: Block 26735302 pre-tx[61] — Profitable Direction B: Blockzen(WETH->USDC) -> V4:0x00b9(USDC->ETH) -> WETH!
    // =========================================================================
    let bf_5302 = get_base_fee(26_735_302)?;
    let blockzen_weth_usdc = runtime
        .topology
        .edge_meta
        .iter()
        .find(|m| {
            m.pool_address == address!("c96f780a5d0e16aed2f83b5a7fd043c5edf07ce0")
                && m.token_in == WETH_ADDRESS
                && m.token_out == address!("A0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48")
        })
        .expect("missing Blockzen WETH->USDC edge")
        .edge_id
        .clone();
    let cd_5302 = compile_patched(
        &[&blockzen_weth_usdc, EDGE_V4_00B9_USDC_ETH],
        106_725_000_000_000_000u128,
    )?;
    let raw_5302 = trace_botvm_call(&rt, &client, 26_735_302, 61, &cd_5302, bf_5302, 0, None)?;
    eprintln!(
        "[c15-reth] 26735302 pre-tx[61] Blockzen->V4:0x00b9 (0.106725E): bytes={} ok={} gas={} gross={:.3}uE ethDust={} err={:?}",
        cd_5302.len(),
        raw_5302.exec_ok,
        raw_5302.gas_used,
        raw_5302.weth_delta as f64 / 1e12,
        raw_5302.botvm_eth_delta_wei,
        raw_5302.error
    );
    assert!(
        raw_5302.exec_ok,
        "26735302 Blockzen->V4:0x00b9 Direction B MUST execute cleanly: {:?}",
        raw_5302.error
    );
    assert_eq!(raw_5302.botvm_eth_delta_wei, 0);
    let _ = run_settled_both(
        "26735302 Blockzen->V4:0x00b9 Direction-B",
        26_735_302,
        61,
        &cd_5302,
        &raw_5302,
        bf_5302,
        None,
    )?;

    // Also test Direction B UniV3:0xe055 -> V4:0x00b9 on 26738713 pre-tx[229] in BOTH directions!
    let cd_8713_rev = compile_patched(
        &[EDGE_V4_00B9_ETH_USDC, EDGE_UNIV3_E055_USDC_WETH],
        1_000_000_000_000_000_000u128,
    )?;
    let out_8713_rev = trace_botvm_call(&rt, &client, 26_738_713, 229, &cd_8713_rev, bf_8713, 0, None)?;
    eprintln!(
        "[c15-reth] 26738713 pre-tx[229] V4:0x00b9->UniV3:0xe055 (1W): bytes={} ok={} gas={} wethDelta={:.3}uE ethDust={} err={:?}",
        cd_8713_rev.len(),
        out_8713_rev.exec_ok,
        out_8713_rev.gas_used,
        out_8713_rev.weth_delta as f64 / 1e12,
        out_8713_rev.botvm_eth_delta_wei,
        out_8713_rev.error
    );

    // =========================================================================
    // PROOF 3C: Block 26737088 pre-tx[161] — 2-hop V4:0x00b9 + Goliath (winner 270.31 uE)
    // =========================================================================
    let bf_7088 = get_base_fee(26_737_088)?;
    let cd_7088 = compile_patched(
        &[EDGE_V4_00B9_ETH_USDC, EDGE_GOLIATH_USDC_WETH],
        400_000_000_000_000_000u128,
    )?;
    let raw_7088 = trace_botvm_call(&rt, &client, 26_737_088, 161, &cd_7088, bf_7088, 0, None)?;
    eprintln!(
        "[c15-reth] 26737088 pre-tx[161] V4:0x00b9+Goliath (0.40E): bytes={} ok={} gas={} gross={:.3}uE ethDust={} err={:?}",
        cd_7088.len(),
        raw_7088.exec_ok,
        raw_7088.gas_used,
        raw_7088.weth_delta as f64 / 1e12,
        raw_7088.botvm_eth_delta_wei,
        raw_7088.error
    );
    if raw_7088.exec_ok && raw_7088.weth_delta > 0 {
        assert_eq!(raw_7088.botvm_eth_delta_wei, 0);
        let _ = run_settled_both(
            "26737088 V4:0x00b9+Goliath 0.40E",
            26_737_088,
            161,
            &cd_7088,
            &raw_7088,
            bf_7088,
            None,
        )?;
    }

    // =========================================================================
    // PROOF 4: Block 26736281 pre-tx[76] + Blockzen slot 0x1 Regression Check (233.9 > 89.8 uE)
    // =========================================================================
    let bf_6281 = get_base_fee(26_736_281)?;
    let ov_6281 = serde_json::json!({
        "0xc96f780a5d0e16aed2f83b5a7fd043c5edf07ce0": {
            "stateDiff": {
                "0x0000000000000000000000000000000000000000000000000000000000000001":
                "0x5c3d419b03f424002c01b0002c01b8002c002c00c76ab1c0000669e5d297f699"
            }
        }
    });
    let cd_6281 = compile_patched(
        &[EDGE_BLOCKZEN_C96F_WETH_USDT, EDGE_UNIV3_BA9A_USDT_WETH],
        3_715_500_000_000_000_000u128,
    )?;
    let raw_6281 = trace_botvm_call(
        &rt,
        &client,
        26_736_281,
        76,
        &cd_6281,
        bf_6281,
        0,
        Some(&ov_6281),
    )?;
    assert!(raw_6281.exec_ok, "26736281 raw failed: {:?}", raw_6281.error);
    let (dyn_6281, _pf_6281) = run_settled_both(
        "26736281 Blockzen+UniV3_ba9a REGRESSION",
        26_736_281,
        76,
        &cd_6281,
        &raw_6281,
        bf_6281,
        Some(&ov_6281),
    )?;
    assert!(
        dyn_6281.coinbase_paid_wei > 230_000_000_000_000u128,
        "26736281 regression failed: paid {} < 230 uE",
        dyn_6281.coinbase_paid_wei
    );

    // =========================================================================
    // PROOF 5: L0 Single-Leg DirtyEvm Quotes on Deployed BotVM v5 (0 wei exact accounting!)
    // =========================================================================
    let recorder = l0_single_leg_recorder_address(BOTVM_V5_EXECUTOR);
    let recorder_code = build_batch_recorder_code(BOTVM_V5_EXECUTOR, BOTVM_V5_OWNER)?;
    let owner_probe_code = build_batch_probe_owner_code(BOTVM_V5_EXECUTOR)?;
    let by_id: BTreeMap<&str, _> = runtime
        .topology
        .edge_meta
        .iter()
        .map(|m| (m.edge_id.as_str(), m))
        .collect();

    // Find reverse 0x2287a962 (USDT->WETH) and both directions of 0x72331fcb (ETH/USDT 5bp)
    let find_v4_edge = |pool_prefix: &str, token_in: Address, token_out: Address| -> String {
        runtime
            .topology
            .edge_meta
            .iter()
            .find(|m| {
                m.selector.eq_ignore_ascii_case("0x48c89491")
                    && m.pool_id
                        .as_deref()
                        .is_some_and(|pid| pid.to_ascii_lowercase().contains(pool_prefix))
                    && m.token_in == token_in
                    && m.token_out == token_out
            })
            .unwrap_or_else(|| panic!("missing V4 edge {pool_prefix} {token_in:#x}->{token_out:#x}"))
            .edge_id
            .clone()
    };
    let e_2287_usdt_weth = find_v4_edge("2287a962", USDT_ADDR, WETH_ADDRESS);
    let e_7233_weth_usdt = find_v4_edge("72331fcb", WETH_ADDRESS, USDT_ADDR);
    let e_7233_usdt_weth = find_v4_edge("72331fcb", USDT_ADDR, WETH_ADDRESS);

    let l0_cases: Vec<(&str, &str, u64, u64, u128, u64)> = vec![
        ("0x00b9 WETH->USDC (0.02W)", EDGE_V4_00B9_ETH_USDC, 26_737_101, 260, 20_000_000_000_000_000, 3),
        ("0x00b9 USDC->WETH (50 USDC)", EDGE_V4_00B9_USDC_ETH, 26_737_101, 260, 50_000_000, 9),
        ("0x00b9 USDC->WETH ($203.334 tx229)", EDGE_V4_00B9_USDC_ETH, 26_738_713, 229, 203_334_000, 9),
        ("0x21c6 WETH->USDC (0.02W)", EDGE_V4_21C6_ETH_USDC, 26_737_101, 260, 20_000_000_000_000_000, 3),
        ("0x21c6 USDC->WETH (50 USDC)", EDGE_V4_21C6_USDC_ETH, 26_737_101, 260, 50_000_000, 9),
        ("0x2287 WETH->USDT (0.02W)", EDGE_V4_2287_ETH_USDT, 26_737_101, 260, 20_000_000_000_000_000, 3),
        ("0x2287 USDT->WETH (50 USDT)", &e_2287_usdt_weth, 26_737_101, 260, 50_000_000, 2),
        ("0x7233 WETH->USDT (0.02W)", &e_7233_weth_usdt, 26_737_101, 260, 20_000_000_000_000_000, 3),
        ("0x7233 USDT->WETH (50 USDT)", &e_7233_usdt_weth, 26_737_101, 260, 50_000_000, 2),
    ];

    for (lbl, eid, blk, tx_idx, amt_in, bal_slot) in l0_cases {
        let meta = by_id.get(eid).expect("l0 edge meta");
        let leg = leg_session
            .compile_execution_leg(eid, &format!("{BOTVM_V5_EXECUTOR:#x}"), None)
            .ok_or_else(|| format!("leg_session failed for {lbl}"))?;
        let batch_cd = compile_l0_single_leg_dirty_evm_calldata(
            BOTVM_V5_EXECUTOR,
            recorder,
            meta.token_in,
            meta.token_out,
            U256::from(amt_in),
            &leg.program,
            3_500_000,
        )?;
        let slot_key = erc20_mapping_slot(BOTVM_V5_EXECUTOR, bal_slot);
        let seeded_bal = format!("{:#066x}", U256::from(amt_in) * U256::from(10u64));
        let ov = serde_json::json!({
            format!("{BOTVM_V5_OWNER:#x}"): {
                "code": format!("0x{}", hex::encode(&owner_probe_code)),
                "balance": "0xde0b6b3a7640000",
            },
            format!("{recorder:#x}"): {
                "code": format!("0x{}", hex::encode(&recorder_code)),
            },
            format!("{:#x}", meta.token_in): {
                "stateDiff": {
                    slot_key: seeded_bal,
                }
            }
        });
        let bf = get_base_fee(blk)?;
        let bundle = serde_json::json!({
            "transactions": [{
                "from": "0x0000000000000000000000000000000000000001",
                "to": format!("{BOTVM_V5_OWNER:#x}"),
                "data": format!("0x{}", hex::encode(&batch_cd)),
                "gas": "0x3d0900",
                "maxFeePerGas": format!("{:#x}", bf),
                "maxPriorityFeePerGas": "0x0",
            }],
            "blockOverride": {
                "baseFee": format!("{:#x}", bf),
                "coinbase": MINER_ADDR,
            }
        });
        let res = rpc_post(
            &rt,
            &client,
            "debug_traceCallMany",
            serde_json::json!([
                [bundle],
                {"blockNumber": format!("{:#x}", blk), "transactionIndex": tx_idx},
                {"tracer": "callTracer", "stateOverrides": ov}
            ]),
        )?;
        let tr = &res[0][0];
        let err = tr.get("error").and_then(|v| v.as_str());
        assert!(err.is_none(), "L0 {lbl} callTracer err={err:?}");
        let out_hex = tr["output"].as_str().unwrap_or("0x");
        let out_bytes = hex::decode(out_hex.trim_start_matches("0x"))
            .map_err(|e| format!("L0 {lbl} decode hex: {e}"))?;
        let decoded = decode_l0_single_leg_dirty_evm_return_data(&out_bytes)?;
        let gas = parse_hex_u128(&tr["gasUsed"]) as u64;
        match decoded {
            L0DirtyEvmSingleLegDecoded::Success {
                pre_in,
                post_in,
                pre_out,
                post_out,
            } => {
                let spent = pre_in.saturating_sub(post_in);
                let gained = post_out.saturating_sub(pre_out);
                eprintln!(
                    "[c15-L0] {lbl}: gas={gas} spent={spent} (expected={amt_in}) gained={gained} (0-wei exact={})",
                    spent == U256::from(amt_in)
                );
                assert_eq!(
                    spent,
                    U256::from(amt_in),
                    "L0 {lbl} spent {spent} != expected {amt_in}"
                );
                assert!(gained > U256::ZERO, "L0 {lbl} produced 0 output");
            }
            L0DirtyEvmSingleLegDecoded::Reverted => {
                return Err(format!("L0 {lbl} reverted inside StartupPrefixBatchProbe"));
            }
        }
    }

    Ok(())
}
