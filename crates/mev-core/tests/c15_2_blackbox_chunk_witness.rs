//! `C15.2 (3A)` Integration & Real-Reth Deployed `BotVM v5 (0xC02FC3e6)` Witness Tests.
//!
//! Default unit/integration tests (run by `cargo test`):
//! - `test_c15_2_chunk_leg_exact_conservation_and_bounds`: verifies `build_chunked_execution_leg`
//!   exact `0 wei` input conservation, instruction cap, and `N < 2` / `N > 32` rejection.
//! - `test_c15_2_blackbox_normal_integral_amm_zero_false_positives`: verifies normal integral AMMs
//!   never trigger chunking (`0` false positives in `<= 4` Stage-1 probes).
//! - `test_c15_2_blackbox_quadratic_reset_amm_auto_discovers_and_settles_0x17`: verifies generic
//!   quadratic per-call-reset pool automatically triggers, improves net profit strictly after gas,
//!   and settles cleanly via `settle_verified_execution` (`V5Dynamic0x17`).
//! - `test_c15_2_blackbox_per_call_capped_amm_auto_discovers_chunks`: verifies Stage 1B detects
//!   per-call-capped pools and scales chunk count cleanly.
//!
//! `#[ignore]` Live Local-Reth Deployed `BotVM v5 (0xC02FC3e6)` Witness (`0` Alchemy CU):
//! - `live_reth_26738704_tx133_blackbox_chunk_beats_winner`: proves on block `26738704 tx[133]`
//!   (winner `0.299806 mE`) that `optimize_blackbox_chunked_cycle` + `settle_chunked_cycle_winner`
//!   (`V5Dynamic0x17`) automatically discovers multi-chunk execution from opaque catalog edge IDs
//!   (ZERO hardcoded protocol formulas / ZERO hand-assembled opcodes) and produces a single
//!   deployed `BotVM v5` transaction paying `> 0.299806 mE` (`WOULD_LAND`) with `0 wei`
//!   `prestateTracer(diffMode: true)` coinbase balance-delta parity.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::path::Path;
use std::str::FromStr;
use std::sync::Arc;

use alloy_primitives::{keccak256, Address, B256, U256};
use mev_botvm::constants::{
    ADDR_USDC, ADDR_WETH, BOTVM_V4_DYNAMIC_OPCODES_MAGIC_HEX, BOTVM_V5_DYNAMIC_SWEEP_MAGIC_HEX,
};
use mev_botvm::encoder::{address_to_bytes, bytes_to_hex};
use mev_botvm::execution_policy::{CompiledExecutionLeg, ExecutionLegSession};
use mev_botvm::route_compiler::{BackrunRouteCompiler, FundingChoice, RouteEdgeDescriptor};
use mev_botvm::runtime_amount_program::{CallPatchSpec, RuntimeAmountProgram, RuntimeCallSpec};
use mev_botvm::template_cache::CycleTemplateCache;
use mev_botvm::{
    build_chunked_execution_leg, compile_chunked_cycle_execution, split_amount_exact_conservation,
    MAX_BLACKBOX_CHUNKS, MIN_BLACKBOX_CHUNKS,
};
use mev_contracts::SystemClock;
use mev_core::evaluator::build_backrun_route_compiler_from_ready;
use mev_core::ready::{load_ready_runtime, SealedPackageLoadOptions};
use mev_core::settlement::coinbase_bribe::WethSweepEncodingMode;
use mev_core::sizing::{
    optimize_blackbox_chunked_cycle, settle_chunked_cycle_winner, signed_net_profit_wei,
    BlackBoxChunkConfig, BlackBoxChunkProbeInput, ChunkProbeSimResult,
    DEFAULT_BLACKBOX_CHUNK_MAX_CHUNKS, DEFAULT_BLACKBOX_CHUNK_MAX_GAS,
};
use mev_selector_vm::definition::SelectorNativeCatalog;
use num_bigint::{BigInt, BigUint};
use serde_json::{json, Value};

const TEST_EXECUTOR: &str = "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9";
const TEST_OWNER: &str = "0xb8578b6de173c8554ff0390db5a7effa567dda3c";
const TEST_POOL_0: &str = "0x1111111111111111111111111111111111111111";
const TEST_POOL_1: &str = "0x2222222222222222222222222222222222222222";

struct MockLegSession {
    legs: BTreeMap<String, CompiledExecutionLeg>,
}

impl ExecutionLegSession for MockLegSession {
    fn executor(&self) -> &str {
        TEST_EXECUTOR
    }
    fn is_prepared(&self, edge_id: &str) -> bool {
        self.legs.contains_key(edge_id)
    }
    fn prepare_edges(&self, _edge_ids: &[String]) -> Result<usize, String> {
        Ok(self.legs.len())
    }
    fn execution_variant_ids(&self, _edge_id: &str) -> Vec<String> {
        vec!["default".to_string()]
    }
    fn compile_execution_leg(
        &self,
        edge_id: &str,
        _executor: &str,
        _variant_id: Option<&str>,
    ) -> Option<CompiledExecutionLeg> {
        self.legs.get(edge_id).cloned()
    }
}

fn mock_push_leg(token_in: &str, token_out: &str, pool: &str) -> CompiledExecutionLeg {
    let mut xfer = vec![0u8; 68];
    xfer[0..4].copy_from_slice(&[0xa9, 0x05, 0x9c, 0xbb]);
    xfer[16..36].copy_from_slice(&address_to_bytes(pool).expect("pool"));

    let mut swap = vec![0u8; 100];
    swap[0..4].copy_from_slice(&[0xde, 0xad, 0xbe, 0xef]);
    swap[16..36].copy_from_slice(&address_to_bytes(token_in).expect("tin"));
    swap[48..68].copy_from_slice(&address_to_bytes(token_out).expect("tout"));

    let mut prog = RuntimeAmountProgram::new();
    prog.call(
        token_in,
        &xfer,
        &RuntimeCallSpec {
            patches: vec![CallPatchSpec { offset: 36, reg: 0 }],
            ..RuntimeCallSpec::default()
        },
    )
    .expect("xfer");
    prog.call(
        pool,
        &swap,
        &RuntimeCallSpec {
            patches: vec![CallPatchSpec { offset: 68, reg: 0 }],
            ..RuntimeCallSpec::default()
        },
    )
    .expect("swap");
    let bytes = prog.bytes().expect("bytes");
    CompiledExecutionLeg {
        token_in: token_in.to_string(),
        token_out: token_out.to_string(),
        program_hex: bytes_to_hex(&bytes),
        program: bytes,
        input_mode: None,
        variant_id: Some("mock-push".to_string()),
        is_dynamic_signed: false,
        used_rate_fallback: false,
    }
}

fn build_mock_compiler() -> BackrunRouteCompiler {
    let weth = format!("{ADDR_WETH:#x}");
    let usdc = format!("{ADDR_USDC:#x}");
    let mut legs = BTreeMap::new();
    legs.insert(
        "edge-hop0".to_string(),
        mock_push_leg(&weth, &usdc, TEST_POOL_0),
    );
    legs.insert(
        "edge-hop1".to_string(),
        mock_push_leg(&usdc, &weth, TEST_POOL_1),
    );

    let v5_code = format!(
        "0x6000{BOTVM_V4_DYNAMIC_OPCODES_MAGIC_HEX}{BOTVM_V5_DYNAMIC_SWEEP_MAGIC_HEX}"
    );
    let mut compiler = BackrunRouteCompiler::new(
        TEST_EXECUTOR.to_string(),
        TEST_OWNER.to_string(),
        Some(v5_code),
        true,
        Arc::new(MockLegSession { legs }),
        Arc::new(CycleTemplateCache::new(16)),
    );
    compiler.register_edge(RouteEdgeDescriptor {
        edge_id: "edge-hop0".to_string(),
        pool_address: TEST_POOL_0.to_string(),
        token_in: weth.clone(),
        token_out: usdc.clone(),
        instance_key: "pool-0".to_string(),
        resources: vec!["pool-0".to_string()],
        conflict_resources: vec!["pool-0".to_string()],
        leaves_standing_position: false,
        is_dynamic_rfq: false,
        is_credit: false,
    });
    compiler.register_edge(RouteEdgeDescriptor {
        edge_id: "edge-hop1".to_string(),
        pool_address: TEST_POOL_1.to_string(),
        token_in: usdc,
        token_out: weth.clone(),
        instance_key: "pool-1".to_string(),
        resources: vec!["pool-1".to_string()],
        conflict_resources: vec!["pool-1".to_string()],
        leaves_standing_position: false,
        is_dynamic_rfq: false,
        is_credit: false,
    });
    compiler.register_funding(
        &weth,
        FundingChoice::morpho_default(BigInt::from(500_000_000_000_000_000_000u128)),
    );
    compiler
}

#[test]
fn test_c15_2_chunk_leg_exact_conservation_and_bounds() {
    let weth = format!("{ADDR_WETH:#x}");
    let usdc = format!("{ADDR_USDC:#x}");
    let leg = mock_push_leg(&usdc, &weth, TEST_POOL_1);

    assert_eq!(MAX_BLACKBOX_CHUNKS, 32);
    assert_eq!(DEFAULT_BLACKBOX_CHUNK_MAX_CHUNKS, 32);
    assert_eq!(DEFAULT_BLACKBOX_CHUNK_MAX_GAS, 2_600_000);
    let def_cfg = BlackBoxChunkConfig::default();
    assert_eq!(def_cfg.max_chunks, 32);
    assert_eq!(def_cfg.max_total_gas, 2_600_000);

    assert!(build_chunked_execution_leg(&leg, 0).is_err());
    assert!(build_chunked_execution_leg(&leg, 1).is_err());
    assert!(build_chunked_execution_leg(&leg, MAX_BLACKBOX_CHUNKS + 1).is_err());

    let totals = [
        BigInt::from(19u64),
        BigInt::from(1_759_822_189u64),
        BigInt::from(13_754_978_279_432_310_188u128),
        BigInt::from(14_901_233_182_443_890_977u128),
    ];

    for n in MIN_BLACKBOX_CHUNKS..=MAX_BLACKBOX_CHUNKS {
        let chunked = build_chunked_execution_leg(&leg, n).expect("valid chunk count");
        assert_eq!(chunked.token_in, leg.token_in);
        assert_eq!(chunked.token_out, leg.token_out);
        assert_eq!(chunked.program[0], 1);

        for t in &totals {
            let (chunk0, chunk_rest) = split_amount_exact_conservation(t, n).expect("split");
            let reconstructed = &chunk0 + &chunk_rest * BigInt::from(n - 1);
            assert_eq!(&reconstructed, t, "exact 0 wei conservation failed for N={n}");
        }
    }

    let compiler = build_mock_compiler();
    let edge_ids = vec!["edge-hop0".to_string(), "edge-hop1".to_string()];
    let amt = BigInt::from(5_000_000_000_000_000_000u128);
    let c0 = compile_chunked_cycle_execution(&compiler, &edge_ids, 0, 4, &amt, None)
        .expect("compile hop0");
    let c1 = compile_chunked_cycle_execution(&compiler, &edge_ids, 1, 12, &amt, None)
        .expect("compile hop1");
    let c1_32 = compile_chunked_cycle_execution(&compiler, &edge_ids, 1, 32, &amt, None)
        .expect("compile hop1 N=32");
    assert!(!c0.calldata.is_empty());
    assert!(!c1.calldata.is_empty());
    assert_eq!(c1_32.chunk_count, 32);
    assert!(!c1_32.calldata.is_empty());
    assert!(compile_chunked_cycle_execution(&compiler, &edge_ids, 1, 33, &amt, None).is_err());
}

#[test]
fn test_c15_2_blackbox_normal_integral_amm_zero_false_positives() {
    let compiler = build_mock_compiler();
    let cfg = BlackBoxChunkConfig::default();

    // Constant-product integral AMM: output depends ONLY on total amount T, strictly additive!
    let integral_gross = |total_weth: f64| -> u128 {
        // Reserve-style integral curve: g(T) = 0.00015 * T - 0.000025 * T^2, peak at T* = 3.0 WETH (225 uETH)
        let g = 150e-6 * total_weth - 25e-6 * total_weth * total_weth;
        if g > 0.0 {
            (g * 1e18) as u128
        } else {
            0
        }
    };
    let a_star = U256::from(3_000_000_000_000_000_000u128);
    let input = BlackBoxChunkProbeInput {
        edge_ids: vec!["edge-hop0".to_string(), "edge-hop1".to_string()],
        single_optimal_amount_in: a_star,
        single_gross_wei: integral_gross(3.0),
        single_gas_used: 230_000,
        base_fee_wei: 120_000_000,
        profit_tail_edge_id: None,
        max_total_amount_in: None,
    };

    let mut total_probes = 0usize;
    let out = optimize_blackbox_chunked_cycle(&cfg, &compiler, &input, |compiled| {
        total_probes += 1;
        let amt = u128::try_from(&compiled.total_amount_in).unwrap_or(0) as f64 / 1e18;
        let g = integral_gross(amt);
        Ok(ChunkProbeSimResult {
            ok: g > 0,
            gross_profit_wei: g,
            gas_used: 230_000 + (compiled.chunk_count as u64 - 1) * 40_000,
            pre_refund_inner_gas_used: None,
            pre_balance: U256::ZERO,
            post_balance: U256::from(g),
            evm_error: None,
        })
    })
    .expect("no error");

    assert!(out.is_none(), "integral AMM must have 0 false positives");
    assert!(total_probes <= 4, "expected <= 4 probes, got {total_probes}");
}

#[test]
fn test_c15_2_blackbox_quadratic_reset_amm_auto_discovers_and_settles_0x17() {
    let compiler = build_mock_compiler();
    let cfg = BlackBoxChunkConfig::default();
    let base_fee: u128 = 121_121_791;

    let eval_mock = |leg_idx: usize, n: usize, total_weth: f64| -> (bool, u128, u64) {
        let eff_n = if leg_idx == 1 { n as f64 } else { 1.0 };
        if total_weth / eff_n > 8.0 {
            return (false, 0, 250_000);
        }
        let g = 64.0e-6 * total_weth - (1.90e-6 + 7.40e-6 / eff_n) * total_weth * total_weth;
        let gas = 240_000 + ((n - 1) as u64) * 39_000;
        if g > 0.0 {
            (true, (g * 1e18) as u128, gas)
        } else {
            (false, 0, gas)
        }
    };

    let (_, single_gross, single_gas) = eval_mock(1, 1, 3.44);
    let input = BlackBoxChunkProbeInput {
        edge_ids: vec!["edge-hop0".to_string(), "edge-hop1".to_string()],
        single_optimal_amount_in: U256::from(3_440_000_000_000_000_000u128),
        single_gross_wei: single_gross,
        single_gas_used: single_gas,
        base_fee_wei: base_fee,
        profit_tail_edge_id: None,
        max_total_amount_in: None,
    };

    let winner = optimize_blackbox_chunked_cycle(&cfg, &compiler, &input, |compiled| {
        let amt = u128::try_from(&compiled.total_amount_in).unwrap_or(0) as f64 / 1e18;
        let (ok, g, gas) = eval_mock(compiled.chunk_leg_idx, compiled.chunk_count, amt);
        Ok(ChunkProbeSimResult {
            ok,
            gross_profit_wei: g,
            gas_used: gas,
            pre_refund_inner_gas_used: Some(gas),
            pre_balance: U256::from(5_970_000_000_000u64),
            post_balance: U256::from(5_970_000_000_000u64) + U256::from(g),
            evm_error: None,
        })
    })
    .expect("probe ok")
    .expect("must discover chunking");

    assert_eq!(winner.chunk_leg_idx, 1);
    assert!((8..=MAX_BLACKBOX_CHUNKS).contains(&winner.chunk_count));
    assert!(winner.net_profit_wei > winner.single_net_profit_wei * 3);

    let settled = settle_chunked_cycle_winner(
        &winner,
        TEST_EXECUTOR,
        TEST_OWNER,
        base_fee,
        9_900,
        1_000_000_000_000,
        U256::from(2_730_123_595_390_777u128),
        Some(U256::from(5_970_000_000_000u64)),
    )
    .expect("settle ok")
    .expect("settled");
    assert_eq!(settled.sweep_mode, WethSweepEncodingMode::V5Dynamic0x17);
    assert!(settled.decision.coinbase_bid_wei > BigInt::from(280_000_000_000_000u128));
}

#[test]
fn test_c15_2_blackbox_per_call_capped_amm_auto_discovers_chunks() {
    let compiler = build_mock_compiler();
    let cfg = BlackBoxChunkConfig::default();
    let base_fee: u128 = 100_000_000;

    let eval_capped = |leg_idx: usize, n: usize, total_weth: f64| -> (bool, u128, u64) {
        let per_call = if leg_idx == 0 {
            total_weth / (n as f64)
        } else {
            total_weth
        };
        let gas = 220_000 + ((n - 1) as u64) * 35_000;
        if per_call > 1.05 {
            return (false, 0, gas);
        }
        let g = 80e-6 * total_weth - 3.5e-6 * total_weth * total_weth;
        if g > 0.0 {
            (true, (g * 1e18) as u128, gas)
        } else {
            (false, 0, gas)
        }
    };

    let (_, single_gross, single_gas) = eval_capped(0, 1, 1.0);
    let input = BlackBoxChunkProbeInput {
        edge_ids: vec!["edge-hop0".to_string(), "edge-hop1".to_string()],
        single_optimal_amount_in: U256::from(1_000_000_000_000_000_000u128),
        single_gross_wei: single_gross,
        single_gas_used: single_gas,
        base_fee_wei: base_fee,
        profit_tail_edge_id: None,
        max_total_amount_in: None,
    };

    let winner = optimize_blackbox_chunked_cycle(&cfg, &compiler, &input, |compiled| {
        let amt = u128::try_from(&compiled.total_amount_in).unwrap_or(0) as f64 / 1e18;
        let (ok, g, gas) = eval_capped(compiled.chunk_leg_idx, compiled.chunk_count, amt);
        Ok(ChunkProbeSimResult {
            ok,
            gross_profit_wei: g,
            gas_used: gas,
            pre_refund_inner_gas_used: None,
            pre_balance: U256::ZERO,
            post_balance: U256::from(g),
            evm_error: None,
        })
    })
    .expect("probe ok")
    .expect("capped pool must trigger");

    assert_eq!(winner.chunk_leg_idx, 0);
    assert!(winner.chunk_count >= 4);
    assert!(winner.improvement_wei > 200_000_000_000_000);
}

#[test]
fn test_c15_2_blackbox_scales_above_16_chunks_with_synchronized_volume_and_2_6m_gas() {
    let compiler = build_mock_compiler();
    let cfg = BlackBoxChunkConfig::default();
    assert_eq!(cfg.max_chunks, 32);
    assert_eq!(cfg.max_total_gas, 2_600_000);
    let base_fee: u128 = 50_000_000;

    // Quadratic per-call-reset pool where `N=8` peaks near `3 * A*` (`4 * A*` drops, so Phase 2A
    // `t_hit_upper_wall` is false!), while synchronously scaling `(N, T)` across `16..=32` yields
    // a major net-profit surge within the 2.6M gas budget.
    let eval_sync = |leg_idx: usize, n: usize, total_weth: f64| -> (bool, u128, u64) {
        let eff_n = if leg_idx == 1 { n as f64 } else { 1.0 };
        let s = 200.0e-6;
        let b = 4.0e-6;
        let c = 96.0e-6;
        let g = s * total_weth - (b + c / eff_n.powf(0.6)) * total_weth * total_weth;
        let gas = 240_000 + ((n - 1) as u64) * 60_000;
        if g > 0.0 {
            (true, (g * 1e18) as u128, gas)
        } else {
            (false, 0, gas)
        }
    };

    let (_, single_gross, single_gas) = eval_sync(1, 1, 1.0);
    let (_, g8_3x, gas8) = eval_sync(1, 8, 3.0);
    let (_, g8_4x, _) = eval_sync(1, 8, 4.0);
    assert!(
        signed_net_profit_wei(g8_3x, gas8, base_fee)
            > signed_net_profit_wei(g8_4x, gas8, base_fee),
        "N=8 must flatten before 4*A*"
    );

    let input = BlackBoxChunkProbeInput {
        edge_ids: vec!["edge-hop0".to_string(), "edge-hop1".to_string()],
        single_optimal_amount_in: U256::from(1_000_000_000_000_000_000u128),
        single_gross_wei: single_gross,
        single_gas_used: single_gas,
        base_fee_wei: base_fee,
        profit_tail_edge_id: None,
        max_total_amount_in: None,
    };

    let winner = optimize_blackbox_chunked_cycle(&cfg, &compiler, &input, |compiled| {
        let amt = u128::try_from(&compiled.total_amount_in).unwrap_or(0) as f64 / 1e18;
        let (ok, g, gas) = eval_sync(compiled.chunk_leg_idx, compiled.chunk_count, amt);
        Ok(ChunkProbeSimResult {
            ok,
            gross_profit_wei: g,
            gas_used: gas,
            pre_refund_inner_gas_used: Some(gas),
            pre_balance: U256::from(2_000_000_000_000u64),
            post_balance: U256::from(2_000_000_000_000u64) + U256::from(g),
            evm_error: None,
        })
    })
    .expect("probe ok")
    .expect("must discover >16 chunks with synchronized volume scaling");

    assert_eq!(winner.chunk_leg_idx, 1);
    assert!(
        winner.chunk_count > 16 && winner.chunk_count <= 32,
        "expected chunk_count in 17..=32, got {}",
        winner.chunk_count
    );
    assert!(
        winner.total_amount_in > U256::from(4_000_000_000_000_000_000u128),
        "expected synchronized total_amount_in > 4*A*, got {}",
        winner.total_amount_in
    );
    assert!(
        winner.gas_used > 1_200_000 && winner.gas_used <= 2_600_000,
        "expected gas in (1.2M, 2.6M], got {}",
        winner.gas_used
    );

    let settled = settle_chunked_cycle_winner(
        &winner,
        TEST_EXECUTOR,
        TEST_OWNER,
        base_fee,
        9_900,
        1_000_000_000_000,
        U256::from(5_000_000_000_000_000_000u128),
        Some(U256::from(2_000_000_000_000u64)),
    )
    .expect("settle ok")
    .expect("settled 0x17");
    assert_eq!(settled.sweep_mode, WethSweepEncodingMode::V5Dynamic0x17);
    assert!(settled.decision.coinbase_bid_wei > BigInt::from(400_000_000_000_000u128));
}

// ============================================================================
// Live Local-Reth (http://127.0.0.1:8545, 0 Alchemy CU) Deployed BotVM v5 Witness
// ============================================================================

const LOCAL_RETH_RPC: &str = "http://127.0.0.1:8545";
const SEALED_DIR: &str =
    "/opt/mev-cloud/work/releases/c14.0-100b-single-titan/sealed-acceptance";
const SELECTOR_DIR: &str =
    "/opt/mev-cloud/work/releases/c14.0-100b-single-titan/venues/selector-native";
const RELEASE_SHA256: &str =
    "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291";
const BOTVM_V5_HEX: &str = "0xC02FC3e648d963F146f60bcEb3C5A5488EB333e9";
const OWNER_HEX: &str = "0xb8578B6de173C8554FF0390dB5a7effA567DDA3c";

/// Opaque sealed-catalog edge IDs for the `26738704 tx[133]` 2-hop cycle (no protocol logic
/// anywhere in compiler or probe — treated as pure opaque catalog edges).
const BLOCK_26738704: u64 = 26_738_704;
const PARENT_26738703: u64 = 26_738_703;
const TX_INDEX_133: usize = 133;
const WINNER_26738704_TX133_PAY_WEI: u128 = 299_805_970_802_905;
const EDGE_26738704_HOP0: &str =
    "candidate-edge:v1:f0c1391b60007aaa717d227c6edb391de294e0407d67efb50b60d5473b3b8341";
const EDGE_26738704_HOP1: &str =
    "candidate-edge:v1:a0a84d69f6f32325979aff6d7546a5494398ba4863f500ac40579bf1dc4da7b6";

fn parse_hex_u128(s: &str) -> Result<u128, String> {
    let body = s
        .strip_prefix("0x")
        .or_else(|| s.strip_prefix("0X"))
        .unwrap_or(s);
    if body.is_empty() {
        return Ok(0);
    }
    u128::from_str_radix(body, 16).map_err(|e| format!("bad hex u128 {s:?}: {e}"))
}

fn parse_hex_u256(s: &str) -> Result<U256, String> {
    let body = s
        .strip_prefix("0x")
        .or_else(|| s.strip_prefix("0X"))
        .unwrap_or(s);
    if body.is_empty() {
        return Ok(U256::ZERO);
    }
    U256::from_str_radix(body, 16).map_err(|e| format!("bad hex u256 {s:?}: {e}"))
}

fn weth_balance_slot_for(account: Address) -> String {
    let mut preimage = [0u8; 64];
    preimage[12..32].copy_from_slice(account.as_slice());
    preimage[63] = 3; // WETH9 `balanceOf` mapping slot = 3
    format!("{:#x}", keccak256(preimage))
}

#[derive(Debug)]
struct RethExecOutcome {
    exec_ok: bool,
    gas_used: u64,
    botvm_weth_delta_wei: i128,
    weth_withdrawn_wei: u128,
    coinbase_transfer_wei: u128,
    owner_sweep_wei: u128,
    miner_balance_delta_wei: i128,
    pre_weth_balance: U256,
    post_weth_balance: U256,
    revert_reason: Option<String>,
}

fn reth_rpc(
    rt: &tokio::runtime::Runtime,
    client: &reqwest::Client,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    rt.block_on(async {
        let resp = client
            .post(LOCAL_RETH_RPC)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": method,
                "params": params,
            }))
            .send()
            .await
            .map_err(|e| format!("local reth rpc {method} send: {e}"))?;
        let body: Value = resp
            .json()
            .await
            .map_err(|e| format!("local reth rpc {method} json: {e}"))?;
        if let Some(err) = body.get("error") {
            return Err(format!("local reth rpc {method} error: {err}"));
        }
        body.get("result")
            .cloned()
            .ok_or_else(|| format!("local reth rpc {method} missing result"))
    })
}

#[allow(clippy::too_many_arguments)]
fn trace_botvm_on_local_reth(
    rt: &tokio::runtime::Runtime,
    client: &reqwest::Client,
    block_num: u64,
    tx_index: usize,
    base_fee_wei: u128,
    miner_lower: &str,
    botvm_weth_slot: &str,
    calldata_hex: &str,
    gas_limit: u64,
) -> Result<RethExecOutcome, String> {
    let tx_obj = json!({
        "from": OWNER_HEX.to_ascii_lowercase(),
        "to": BOTVM_V5_HEX.to_ascii_lowercase(),
        "data": calldata_hex,
        "gas": format!("0x{gas_limit:x}"),
        "maxFeePerGas": format!("0x{base_fee_wei:x}"),
        "maxPriorityFeePerGas": "0x0",
        "value": "0x0",
    });
    let bundle = json!([{"transactions": [tx_obj]}]);
    let state_ctx = json!({
        "blockNumber": format!("0x{block_num:x}"),
        "transactionIndex": tx_index,
    });

    let call_res = reth_rpc(
        rt,
        client,
        "debug_traceCallMany",
        json!([bundle, state_ctx, {"tracer": "callTracer"}]),
    )?;
    let top = call_res
        .get(0)
        .and_then(|b| b.get(0))
        .ok_or_else(|| "callTracer missing top result".to_string())?;
    let err_str = top.get("error").and_then(Value::as_str).map(ToString::to_string);
    let exec_ok = err_str.is_none();
    let gas_used = parse_hex_u128(top.get("gasUsed").and_then(Value::as_str).unwrap_or("0x0"))? as u64;

    let weth_lower = format!("{ADDR_WETH:#x}");
    let owner_lower = OWNER_HEX.to_ascii_lowercase();
    let mut weth_withdrawn_wei = 0u128;
    let mut coinbase_transfer_wei = 0u128;
    let mut owner_sweep_wei = 0u128;

    if let Some(calls) = top.get("calls").and_then(Value::as_array) {
        for sub in calls {
            if sub.get("error").is_some() {
                continue;
            }
            let to = sub
                .get("to")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_ascii_lowercase();
            let inp = sub
                .get("input")
                .and_then(Value::as_str)
                .unwrap_or("0x")
                .to_ascii_lowercase();
            let val = parse_hex_u128(sub.get("value").and_then(Value::as_str).unwrap_or("0x0"))?;
            if to == weth_lower && inp.starts_with("0x2e1a7d4d") && inp.len() >= 74 {
                weth_withdrawn_wei = weth_withdrawn_wei
                    .saturating_add(parse_hex_u128(&inp[10..74])?);
            } else if to == miner_lower && val > 0 {
                coinbase_transfer_wei = coinbase_transfer_wei.saturating_add(val);
            } else if to == owner_lower && val > 0 {
                owner_sweep_wei = owner_sweep_wei.saturating_add(val);
            }
        }
    }

    let diff_res = reth_rpc(
        rt,
        client,
        "debug_traceCallMany",
        json!([
            bundle,
            state_ctx,
            {"tracer": "prestateTracer", "tracerConfig": {"diffMode": true}}
        ]),
    )?;
    let d0 = diff_res
        .get(0)
        .and_then(|b| b.get(0))
        .ok_or_else(|| "prestateTracer missing result".to_string())?;

    let lookup_account = |side: &str, addr: &str| -> Option<&Value> {
        let map = d0.get(side)?.as_object()?;
        map.iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(addr))
            .map(|(_, v)| v)
    };

    let pre_miner = lookup_account("pre", miner_lower)
        .and_then(|a| a.get("balance"))
        .and_then(Value::as_str)
        .map(parse_hex_u256)
        .transpose()?
        .unwrap_or(U256::ZERO);
    let post_miner = lookup_account("post", miner_lower)
        .and_then(|a| a.get("balance"))
        .and_then(Value::as_str)
        .map(parse_hex_u256)
        .transpose()?
        .unwrap_or(pre_miner);
    let miner_balance_delta_wei: i128 = if post_miner >= pre_miner {
        i128::try_from(post_miner - pre_miner).unwrap_or(i128::MAX)
    } else {
        -i128::try_from(pre_miner - post_miner).unwrap_or(i128::MAX)
    };

    let read_weth_slot = |side: &str| -> Result<Option<U256>, String> {
        let Some(acc) = lookup_account(side, &weth_lower) else {
            return Ok(None);
        };
        let Some(st) = acc.get("storage").and_then(Value::as_object) else {
            return Ok(None);
        };
        for (k, v) in st {
            if k.eq_ignore_ascii_case(botvm_weth_slot) {
                if let Some(hex_val) = v.as_str() {
                    return Ok(Some(parse_hex_u256(hex_val)?));
                }
            }
        }
        Ok(None)
    };

    let pre_weth_balance = read_weth_slot("pre")?.unwrap_or(U256::ZERO);
    let post_weth_balance = read_weth_slot("post")?.unwrap_or(pre_weth_balance);
    let botvm_weth_delta_wei: i128 = if post_weth_balance >= pre_weth_balance {
        i128::try_from(post_weth_balance - pre_weth_balance).unwrap_or(i128::MAX)
    } else {
        -i128::try_from(pre_weth_balance - post_weth_balance).unwrap_or(i128::MAX)
    };

    Ok(RethExecOutcome {
        exec_ok,
        gas_used,
        botvm_weth_delta_wei,
        weth_withdrawn_wei,
        coinbase_transfer_wei,
        owner_sweep_wei,
        miner_balance_delta_wei,
        pre_weth_balance,
        post_weth_balance,
        revert_reason: err_str,
    })
}

#[ignore]
#[test]
fn live_reth_26738704_tx133_blackbox_chunk_beats_winner() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .expect("reqwest client");

    // 1. Fetch parent/target block headers, deployed BotVM v5 runtime code, and balances from local Reth ONLY.
    let parent_blk = reth_rpc(
        &rt,
        &client,
        "eth_getBlockByNumber",
        json!([format!("0x{PARENT_26738703:x}"), false]),
    )
    .expect("parent block");
    let target_blk = reth_rpc(
        &rt,
        &client,
        "eth_getBlockByNumber",
        json!([format!("0x{BLOCK_26738704:x}"), false]),
    )
    .expect("target block");
    let parent_hash_hex = parent_blk["hash"].as_str().expect("parent hash");
    let parent_hash = B256::from_str(parent_hash_hex).expect("parse parent hash");
    let base_fee_wei =
        parse_hex_u128(target_blk["baseFeePerGas"].as_str().expect("baseFee")).expect("baseFee");
    let miner_lower = target_blk["miner"]
        .as_str()
        .expect("miner")
        .to_ascii_lowercase();

    let botvm_code = reth_rpc(
        &rt,
        &client,
        "eth_getCode",
        json!([BOTVM_V5_HEX, format!("0x{PARENT_26738703:x}")]),
    )
    .expect("botvm code")
    .as_str()
    .expect("botvm code str")
    .to_string();
    assert!(
        botvm_code.len() > 200,
        "deployed BotVM v5 code must be present on local Reth"
    );

    let owner_bal_wei = parse_hex_u256(
        reth_rpc(
            &rt,
            &client,
            "eth_getBalance",
            json!([OWNER_HEX, format!("0x{PARENT_26738703:x}")]),
        )
        .expect("owner balance")
        .as_str()
        .expect("owner bal str"),
    )
    .expect("parse owner bal");

    let botvm_addr = Address::from_str(BOTVM_V5_HEX).expect("botvm addr");
    let owner_addr = Address::from_str(OWNER_HEX).expect("owner addr");
    let botvm_weth_slot = weth_balance_slot_for(botvm_addr);
    let pre_weth_wei = parse_hex_u256(
        reth_rpc(
            &rt,
            &client,
            "eth_getStorageAt",
            json!([
                format!("{ADDR_WETH:#x}"),
                botvm_weth_slot,
                format!("0x{PARENT_26738703:x}")
            ]),
        )
        .expect("pre weth storage")
        .as_str()
        .expect("pre weth str"),
    )
    .expect("parse pre weth");

    // 2. Load production sealed catalog & BackrunRouteCompiler (ZERO hardcoded swap calldata!).
    let clock = SystemClock;
    let opts = SealedPackageLoadOptions {
        expected_release_sha256: Some(RELEASE_SHA256.to_string()),
        ..SealedPackageLoadOptions::default()
    };
    let ready = load_ready_runtime(Path::new(SEALED_DIR), Path::new(SELECTOR_DIR), &opts, &clock)
        .expect("load ready runtime");
    let catalog = Arc::new(
        SelectorNativeCatalog::load_from_dir(Path::new(SELECTOR_DIR)).expect("load selector dir"),
    );
    let (compiler, leg_session) = build_backrun_route_compiler_from_ready(
        botvm_addr,
        owner_addr,
        Some(botvm_code),
        Arc::clone(&catalog),
        &ready,
        4096,
    );
    leg_session.update_block_context(PARENT_26738703, parent_hash, 1);
    compiler.replace_token_valuation_ratios(&[(
        format!("{ADDR_USDC:#x}"),
        BigUint::from(1_000_000_000_000_000_000u128),
        BigUint::from(1_534_721_500u64),
    )]);

    let edge_ids = vec![
        EDGE_26738704_HOP0.to_string(),
        EDGE_26738704_HOP1.to_string(),
    ];

    // 3. Measure unchunked single-call baseline peak (3.43873 WETH) on deployed BotVM v5!
    let single_opt_amount_u256 = U256::from(3_438_730_627_476_776_980u128);
    let single_opt_amount_bi = BigInt::from(3_438_730_627_476_776_980u128);
    let (_, single_calldata) = compiler
        .compile_cycle_execution(&edge_ids, &single_opt_amount_bi, None)
        .expect("compile unchunked single");
    let single_hex = bytes_to_hex(&single_calldata);
    let single_trace = trace_botvm_on_local_reth(
        &rt,
        &client,
        BLOCK_26738704,
        TX_INDEX_133,
        base_fee_wei,
        &miner_lower,
        &botvm_weth_slot,
        &single_hex,
        2_000_000,
    )
    .expect("trace single");
    assert!(
        single_trace.exec_ok && single_trace.botvm_weth_delta_wei > 0,
        "unchunked baseline must succeed: {:?}",
        single_trace.revert_reason
    );
    let single_gross_wei = single_trace.botvm_weth_delta_wei as u128;
    let single_gas_used = single_trace.gas_used;
    eprintln!(
        "[C15.2 26738704 tx[133]] SINGLE baseline: amt={:.4}W gas={} gross={:.4}mE (winner pay={:.4}mE)",
        3.438730627476777f64,
        single_gas_used,
        single_gross_wei as f64 / 1e15,
        WINNER_26738704_TX133_PAY_WEI as f64 / 1e15,
    );

    // 4. Run 100% black-box multi-chunk detector & optimizer against local Reth deployed BotVM v5!
    let cfg = BlackBoxChunkConfig::default();
    let probe_input = BlackBoxChunkProbeInput {
        edge_ids: edge_ids.clone(),
        single_optimal_amount_in: single_opt_amount_u256,
        single_gross_wei,
        single_gas_used,
        base_fee_wei,
        profit_tail_edge_id: None,
        max_total_amount_in: None,
    };

    let winner = optimize_blackbox_chunked_cycle(&cfg, &compiler, &probe_input, |compiled| {
        let cd_hex = bytes_to_hex(&compiled.calldata);
        let tr = trace_botvm_on_local_reth(
            &rt,
            &client,
            BLOCK_26738704,
            TX_INDEX_133,
            base_fee_wei,
            &miner_lower,
            &botvm_weth_slot,
            &cd_hex,
            3_000_000,
        )?;
        let ok = tr.exec_ok && tr.botvm_weth_delta_wei > 0;
        let gross = if ok {
            tr.botvm_weth_delta_wei as u128
        } else {
            0
        };
        eprintln!(
            "  [probe leg={} N={:2} amt={:6.2}W hop0Cb={} hoist={} pipe={}] ok={} gas={} gross={:.4}mE rev={:?}",
            compiled.chunk_leg_idx,
            compiled.chunk_count,
            u128::try_from(&compiled.total_amount_in).unwrap_or(0) as f64 / 1e18,
            compiled.used_hop0_flash_swap,
            compiled.used_hoisted_push,
            compiled.used_direct_pipe,
            ok,
            tr.gas_used,
            gross as f64 / 1e15,
            tr.revert_reason,
        );
        Ok(ChunkProbeSimResult {
            ok,
            gross_profit_wei: gross,
            gas_used: tr.gas_used,
            // `callTracer` reports post-refund billed tx gas (not pre-refund inner gas),
            // so pass `None` and let `resolve_dynamic_expected_inner_gas` apply the 5/4 refund buffer.
            pre_refund_inner_gas_used: None,
            pre_balance: tr.pre_weth_balance,
            post_balance: tr.post_weth_balance,
            evm_error: tr.revert_reason,
        })
    })
    .expect("blackbox optimizer ok")
    .expect("blackbox optimizer MUST automatically discover chunking on 26738704 tx[133]");

    eprintln!(
        "[C15.2 26738704 tx[133]] BLACKBOX WINNER: leg={} N={} amt={:.4}W rawGas={} gross={:.4}mE net={:.4}mE (vs singleNet={:.4}mE, +lift={:.4}mE) probes=({}+{})",
        winner.chunk_leg_idx,
        winner.chunk_count,
        u128::try_from(winner.total_amount_in).unwrap_or(0) as f64 / 1e18,
        winner.gas_used,
        winner.gross_profit_wei as f64 / 1e15,
        winner.net_profit_wei as f64 / 1e15,
        winner.single_net_profit_wei as f64 / 1e15,
        winner.improvement_wei as f64 / 1e15,
        winner.stage1_probes_run,
        winner.stage2_probes_run,
    );

    assert_eq!(winner.chunk_leg_idx, 1);
    assert!(winner.chunk_count >= 8 && winner.chunk_count <= MAX_BLACKBOX_CHUNKS);
    assert!(winner.gas_used <= cfg.max_total_gas);

    // 5. Settle through production `settle_verified_execution` (`V5Dynamic0x17`)!
    let settled = settle_chunked_cycle_winner(
        &winner,
        BOTVM_V5_HEX,
        OWNER_HEX,
        base_fee_wei,
        9_900,
        1_000_000_000_000,
        owner_bal_wei,
        Some(pre_weth_wei),
    )
    .expect("settle ok")
    .expect("settled 0x17");
    assert_eq!(settled.sweep_mode, WethSweepEncodingMode::V5Dynamic0x17);

    // 6. Execute final settled `V5Dynamic0x17` tx on deployed BotVM v5 at `(26738704, tx[133])`
    //    with independent `prestateTracer(diffMode: true)` coinbase balance-delta parity!
    let final_trace = trace_botvm_on_local_reth(
        &rt,
        &client,
        BLOCK_26738704,
        TX_INDEX_133,
        base_fee_wei,
        &miner_lower,
        &botvm_weth_slot,
        &settled.sweep_calldata_hex,
        3_000_000,
    )
    .expect("trace settled 0x17");

    let base_gas_cost_wei = u128::from(final_trace.gas_used) * base_fee_wei;
    let owner_net_wei = final_trace.owner_sweep_wei as i128 - base_gas_cost_wei as i128;
    let vs_winner_delta_wei =
        final_trace.coinbase_transfer_wei as i128 - WINNER_26738704_TX133_PAY_WEI as i128;

    eprintln!(
        "[C15.2 26738704 tx[133]] SETTLED 0x17 FINAL WITNESS: ok={} gas={} grossWei={} ({:.4}mE) coinbasePaidWei={} ({:.4}mE) minerDeltaWei={} ({:.4}mE) ownerNetWei={} ({:.4}mE) vsWinWei={:+} ({:+.4}mE) parity={} verdict={}",
        final_trace.exec_ok,
        final_trace.gas_used,
        final_trace.weth_withdrawn_wei,
        final_trace.weth_withdrawn_wei as f64 / 1e15,
        final_trace.coinbase_transfer_wei,
        final_trace.coinbase_transfer_wei as f64 / 1e15,
        final_trace.miner_balance_delta_wei,
        final_trace.miner_balance_delta_wei as f64 / 1e15,
        owner_net_wei,
        owner_net_wei as f64 / 1e15,
        vs_winner_delta_wei,
        vs_winner_delta_wei as f64 / 1e15,
        final_trace.miner_balance_delta_wei == final_trace.coinbase_transfer_wei as i128,
        if final_trace.exec_ok && final_trace.coinbase_transfer_wei > WINNER_26738704_TX133_PAY_WEI {
            "WOULD_LAND"
        } else {
            "LOST"
        },
    );

    assert!(
        final_trace.exec_ok,
        "settled 0x17 BotVM v5 tx MUST succeed: {:?}",
        final_trace.revert_reason
    );
    assert_eq!(
        final_trace.miner_balance_delta_wei,
        final_trace.coinbase_transfer_wei as i128,
        "prestateTracer miner balance delta MUST match coinbase transfer to 0 wei"
    );
    assert!(
        owner_net_wei > 0,
        "owner net profit after base gas must be positive, got {owner_net_wei}"
    );
    assert!(
        final_trace.coinbase_transfer_wei > WINNER_26738704_TX133_PAY_WEI,
        "chunked BotVM v5 0x17 coinbase payout {} must beat winner tx[133] payout {} (WOULD_LAND!)",
        final_trace.coinbase_transfer_wei,
        WINNER_26738704_TX133_PAY_WEI
    );
}
