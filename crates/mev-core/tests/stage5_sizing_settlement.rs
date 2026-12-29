//! Stage 5 Fact-Gate Tests — Unified R3a `SizingEngine`, `0x16`/`0x17` `SettlementAndPacker`,
//! 3 `/rust-anything`-Gated Pure Cores, Stage 0 `7C-v5` Offline SQLite `0 wei` REVM Parity,
//! R-12 Zero Harness Leak, R-21 `< 1 ms` Cancel, `> 64 WETH` Whale Extrapolation, Conflict-Aware
//! Fine Selection, and Claim Sizing Unity (`P0-19` + `BlockSnapshot` + `compile_plan`).
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`
//! - ZERO `SystemTime::now()` (all timestamps via `VirtualClock`)
//! - ZERO Alchemy CU (all mainnet state from read-only Stage 0 offline SQLite fixture)

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Barrier};
use std::time::Instant;

use alloy_primitives::{address, b256, keccak256, Address, Bytes, B256, U256};
use indexmap::IndexMap;
use mev_botvm::adapters::AdapterRegistry;
use mev_botvm::botvm_executor::{build_execute_calldata_bytes, build_raw_execute_calldata_bytes};
use mev_botvm::claim_exit_planner::ClaimCompiledExitLeg;
use mev_botvm::encoder::{encode_call, encode_profit_delta_guard_v4};
use mev_botvm::execution_policy::{CompiledExecutionLeg, ExecutionLegSession};
use mev_botvm::runtime_amount_program::{
    BotVmRuntimeAmountProgram, CallPatchSpec, MathOp, RuntimeCallSpec,
};
use mev_botvm::template_cache::{
    canonical_cycle_route_key, CachedCycleTemplate, CycleTemplateCache, CycleTemplateKey,
};
use mev_botvm::types::BribePaymentMode as BotVmBribeMode;
use mev_botvm::{BackrunRouteCompiler, FundingChoice, RouteEdgeDescriptor};
use mev_contracts::{
    BlockSnapshot, EdgeQuoteEntry, FeeRecipientSpec, HotInternalAccountOverrideWire,
    OpportunitySource, QuoteOverlay, RuntimeClock, StaticEdgeRecord, StaticTopology,
    StreamFrameSnapshot, StreamVenueSnapshot, TokenMarkRate, VirtualClock,
};
use mev_core::r2_overlay::{
    build_batch_probe_owner_code, build_batch_recorder_code, parse_canonical_hex_diff,
    resolve_aligned_fee_recipient, resolve_canonical_fee_recipient_address,
    OfflineSqliteStateFixture, QuoteVersionTracker,
};
use mev_core::ready::{load_ready_runtime, SealedPackageLoadOptions, WETH_ADDRESS};
use mev_core::settlement::coinbase_bribe::{
    build_dynamic_weth_sweep_calldata, build_raw_execute_calldata_hex,
    coinbase_tipper_address_checksum, evaluate_dynamic_0x17_onchain_payout,
    DynamicWethSweepParams, WethSweepEncodingMode, DYNAMIC_WETH_SWEEP_GAS_OVERHEAD,
    WETH_ADDRESS_HEX,
};
use mev_core::settlement::disjoint_cycle_packer::{
    build_packed_multi_cycle_payload, evaluate_packed_multi_cycle_settlement,
    pair_scoped_prop_amm_pool_key, select_disjoint_weth_cycles, EvaluatePackedMultiCycleInput,
    PackCompatibilityLedger, PackableCycleCandidate, PropAmmLegUsage, BOTVM_TRY_SUBSCRIPT_OPCODE,
};
use mev_core::settlement::execution_settlement::{
    evaluate_verified_settlement, ExecutionPaymentInput, VerifiedSettlementOutcome,
    WethPaymentInput,
};
use mev_core::settlement::{
    assert_r3a_overrides_clean, resolve_wave_dependencies_from_frame, u256_to_bigint,
    SettlementAndPacker, SettlementCandidateInput, SettlementConfig, SettlementExecutionContext,
    WaveDependencyVersions, WaveSettlementWinnerKind,
};
use mev_core::sizing::{
    build_r3a_overrides_r12_clean, evaluate_claim_opportunity,
    merge_r3a_overrides_with_state_diff_r12, select_conflict_aware_fine_candidates,
    ClaimOpportunityInput, ClaimProofVerificationInput, FineSelectionCandidate, SizingCycleInput,
    SizingCycleSource, SizingEngine, SizingEngineConfig, SizingRequest, SizingTrialPhase,
    COARSE_WETH_AMOUNTS_WEI,
};
use mev_graph_enum::econ_rules::{
    collect_cycle_conflict_resources, collect_cycle_pack_resources, resolve_r3a_fine_top_k,
    EdgeTopologyIndex, EdgeTopologyRecord, FlashloanBorrowUsage, MAX_SHARED_PROP_AMM_PACK,
};
use mev_revm::exec_facts::{CanonicalStateDiff, StateDiffAccountOverride};
use mev_revm::revm_core::{hot_pool_threads, RevmCoreInner};
use mev_revm::revm_types::{
    WireMdbxAccountOverride, WireMdbxDirtyEdgeInput, WireTargetEnv,
};
use mev_revm::state_db::{decode_compact_bytecode, encode_compact_bytecode, RethAccount};
use mev_selector_vm::declarative_execution::DeclarativeExecutionOptions;
use mev_selector_vm::declarative_values::DeclVal;
use mev_selector_vm::definition::SelectorNativeCatalog;
use mev_selector_vm::request_program::{
    AdapterRequest, AdapterRequestBody, AdapterRequestResult, CallerRef, CanonicalSource,
    EffectObservationKind, FundedCallerOverrideIntent, NativeDelta, ObservedEffects,
    RequestResultCompletion, SimulationCall, SimulationExecutionMode, SimulationRequest,
    TokenDelta, TrustedTransportProvenance,
};
use mev_selector_vm::runtime::CompiledSelectorProgramRuntime;
use num_bigint::BigInt;
use serde_json::Value;

const SEALED_PKG_DIR: &str =
    "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-a-sealed-acceptance";
const STAGE0_FRAMES_0031: &str =
    "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-b-dryrun/state-stream-frames.0031.jsonl";
const STAGE0_FRAMES_0047: &str =
    "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-b-dryrun/state-stream-frames.0047.jsonl";
const STAGE0_SQLITE_FIXTURE: &str =
    "/mnt/reth/golden-stage0-state/r20261225-729c7db1/package-b-state-fixture/state-snapshot-26708683-26708787.sqlite";
const EXPECTED_RELEASE_SHA256: &str =
    "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291";

const BOTVM_EXECUTOR: Address = address!("c02fc3e648d963f146f60bceb3c5a5488eb333e9");
const BOTVM_OWNER: Address = address!("b8578b6de173c8554ff0390db5a7effa567dda3c");
const TITAN_COINBASE: Address = address!("4838b106fce9647bdf1e7877bf73ce8b0bad5f97");
const RECORDER_HARNESS: Address = address!("000000000000000000000000000000000000beef");
const MOCK_POOL_A: Address = address!("100000000000000000000000000000000000000a");
const MOCK_POOL_B: Address = address!("100000000000000000000000000000000000000b");
const MOCK_POOL_WHALE: Address = address!("100000000000000000000000000000000000000f");
const MOCK_CLAIM_TOKEN: Address = address!("2000000000000000000000000000000000000001");
const MOCK_CLAIM_TARGET: Address = address!("2000000000000000000000000000000000000002");
const MOCK_CLAIM_EXIT_POOL: Address = address!("2000000000000000000000000000000000000003");
const SYNTH_PARENT_HASH: B256 =
    b256!("5555555555555555555555555555555555555555555555555555555555555555");

fn selector_native_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join("listener/src/searcher/venues/selector-native")
}

/// WETH `balanceOf[account]` storage slot (`keccak256(abi.encode(account, 3))`).
fn weth_balance_slot(account: Address) -> U256 {
    let mut preimage = [0u8; 64];
    preimage[12..32].copy_from_slice(account.as_slice());
    preimage[63] = 3;
    U256::from_be_bytes(keccak256(preimage).0)
}

type RealBotVmAndWethState = (Vec<u8>, Vec<u8>, Vec<(U256, U256)>);
type SyntheticAccountSpec = (Address, U256, Option<Vec<u8>>, Vec<(U256, U256)>);

const FALLBACK_TAPE_SQLITE_FIXTURE: &str =
    "/opt/mev-cloud/golden-stage0/tapes/c12.1.1-a4e999e75ae6/state-snapshot.sqlite";

/// Loads the real live BotVM v5 runtime bytecode (`0xc02fc3e6...`, 24,042 bytes) and real WETH
/// runtime bytecode directly from the offline Stage 0 SQLite fixture (0 Alchemy CU), falling back
/// to the sealed C12.1.1 tape SQLite fixture containing the exact same immutable mainnet bytecodes
/// when `/mnt/reth/golden-stage0-state/...` is absent.
fn load_real_botvm_v5_and_weth_from_sqlite() -> Result<RealBotVmAndWethState, String> {
    let (fixture_path, base_block) = if Path::new(STAGE0_SQLITE_FIXTURE).exists() {
        (STAGE0_SQLITE_FIXTURE, 26_708_683u64)
    } else {
        (FALLBACK_TAPE_SQLITE_FIXTURE, 26_726_977u64)
    };
    let sqlite = OfflineSqliteStateFixture::open_readonly(fixture_path, base_block)?;
    let (_, botvm_code_opt) = sqlite.read_account_and_code(BOTVM_EXECUTOR, base_block)?.ok_or(
        "BotVM v5 executor account missing from offline SQLite fixture",
    )?;
    let botvm_code = botvm_code_opt.ok_or("BotVM v5 runtime bytecode missing from SQLite")?;
    let (_, weth_code_opt) = sqlite
        .read_account_and_code(WETH_ADDRESS, base_block)?
        .ok_or("WETH account missing from offline SQLite fixture")?;
    let weth_code = weth_code_opt.ok_or("WETH runtime bytecode missing from SQLite")?;
    // Also read BotVM's storage slots 0..4 (owner/immutable state if any)
    let mut botvm_slots = Vec::new();
    for slot_idx in 0u64..8u64 {
        let s = U256::from(slot_idx);
        let v = sqlite.inner().read_storage_at_block(BOTVM_EXECUTOR, s, base_block)?;
        if !v.is_zero() {
            botvm_slots.push((s, v));
        }
    }
    Ok((botvm_code, weth_code, botvm_slots))
}

/// Builds minimal pure-EVM runtime bytecode that calls `ERC20(token).transfer(msg.sender, amount)`
/// and reverts if the transfer fails.
fn build_erc20_payout_pool_code(token: Address, amount: U256) -> Vec<u8> {
    let mut code = Vec::new();
    // mem[0..4] = 0xa9059cbb (transfer(address,uint256))
    code.extend_from_slice(&[0x63, 0xa9, 0x05, 0x9c, 0xbb]); // PUSH4 a9059cbb
    code.extend_from_slice(&[0x60, 0xe0, 0x1b]); // PUSH1 0xe0; SHL
    code.extend_from_slice(&[0x60, 0x00, 0x52]); // PUSH1 0x00; MSTORE
    // mem[4..36] = msg.sender
    code.extend_from_slice(&[0x33, 0x60, 0x04, 0x52]); // CALLER; PUSH1 0x04; MSTORE
    // mem[36..68] = amount
    code.push(0x7f); // PUSH32
    code.extend_from_slice(&amount.to_be_bytes::<32>());
    code.extend_from_slice(&[0x60, 0x24, 0x52]); // PUSH1 0x24; MSTORE
    // CALL(gas, token, 0, 0, 0x44, 0, 0)
    code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0x60, 0x44, 0x60, 0x00, 0x60, 0x00]);
    code.push(0x73); // PUSH20
    code.extend_from_slice(token.as_slice());
    code.extend_from_slice(&[0x5a, 0xf1]); // GAS; CALL
    // ISZERO -> revert
    code.push(0x15);
    let jump_dest_pc = (code.len() + 4) as u8;
    code.extend_from_slice(&[0x60, jump_dest_pc, 0x57]); // PUSH1 revert_pc; JUMPI
    code.push(0x00); // STOP
    code.push(0x5b); // JUMPDEST
    code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0xfd]); // PUSH1 0; PUSH1 0; REVERT
    code
}

/// Builds pure-EVM runtime bytecode for a deep whale pool whose concave profit curve peaks at
/// `x = 256 WETH` (`profit(x) = x / 100 - (x / 10^9)^2 / 51200`), strictly rising across the
/// standard `[0.01 .. 64]` WETH coarse grid so `mev_contracts::build_whale_extrapolation_grid`
/// triggers and finds the true `256 WETH` optimum (`1.28 WETH` profit vs `0.56 WETH` at 64 WETH)!
fn build_whale_concave_weth_pool_code(weth: Address) -> Vec<u8> {
    let mut code = Vec::new();
    // x = CALLDATALOAD(0)
    code.extend_from_slice(&[0x60, 0x00, 0x35]); // [x]
    // lin = x / 100
    code.extend_from_slice(&[0x60, 0x64, 0x81, 0x04]); // [x, lin]
    // x_scaled = x / 1_000_000_000
    code.extend_from_slice(&[0x63, 0x3b, 0x9a, 0xca, 0x00, 0x82, 0x04]); // [x, lin, xs]
    // quad = (xs * xs) / 51_200
    code.extend_from_slice(&[0x80, 0x02]); // [x, lin, xs*xs]
    code.extend_from_slice(&[0x61, 0xc8, 0x00, 0x90, 0x04]); // PUSH2 51200; SWAP1; DIV -> [x, lin, quad]
    // check lin > quad; if NOT (i.e. !(quad < lin)) revert
    code.extend_from_slice(&[0x81, 0x81, 0x11]); // DUP2(lin); DUP2(quad); GT => (quad > lin) wait: stack top is quad, next is lin
    // Let's be explicit on stack order (top = rightmost):
    // Before check: [x, lin, quad]
    // We want: if quad >= lin => revert.
    // Let's clear the last 3 bytes and write exact clean stack ops!
    code.truncate(code.len() - 3);
    // Stack: [x, lin, quad] (top = quad)
    // DUP2 -> [x, lin, quad, lin]; DUP2 -> [x, lin, quad, lin, quad]; GT -> (lin > quad)
    // Wait: GT pops a (top), b (second) and pushes (a > b).
    // If top=lin, second=quad -> GT pushes (lin > quad)!
    code.extend_from_slice(&[0x80, 0x82, 0x11]); // DUP1(quad), DUP3(lin), GT => (lin > quad)! Wait:
    // After DUP1: [x, lin, quad, quad]
    // After DUP3: [x, lin, quad, quad, lin] (top=lin, second=quad)
    // After GT: [x, lin, quad, (lin > quad)]
    code.push(0x15); // ISZERO => !(lin > quad) == (lin <= quad)
    // Placeholder for PUSH2 revert_pc; JUMPI
    let revert_jump_pos = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]); // PUSH2 revert_pc; JUMPI
    // Stack: [x, lin, quad] (top=quad, second=lin)
    // SUB pops top (a), second (b), computes a - b. We want lin - quad, so SWAP1 first!
    code.extend_from_slice(&[0x90, 0x03]); // SWAP1; SUB => [x, profit]
    // mem[36..68] = profit
    code.extend_from_slice(&[0x60, 0x24, 0x52]); // [x]
    code.push(0x50); // POP x -> []
    // mem[0..4] = 0xa9059cbb
    code.extend_from_slice(&[0x63, 0xa9, 0x05, 0x9c, 0xbb]);
    code.extend_from_slice(&[0x60, 0xe0, 0x1b, 0x60, 0x00, 0x52]);
    // mem[4..36] = CALLER
    code.extend_from_slice(&[0x33, 0x60, 0x04, 0x52]);
    // CALL(gas, weth, 0, 0, 0x44, 0, 0)
    code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0x60, 0x44, 0x60, 0x00, 0x60, 0x00]);
    code.push(0x73);
    code.extend_from_slice(weth.as_slice());
    code.extend_from_slice(&[0x5a, 0xf1, 0x15]);
    let revert_jump_pos_2 = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);
    code.push(0x00); // STOP
    let revert_pc = code.len() as u16;
    code.push(0x5b); // JUMPDEST
    code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0xfd]); // REVERT
    // Patch jump targets
    let pc_be = revert_pc.to_be_bytes();
    code[revert_jump_pos + 1] = pc_be[0];
    code[revert_jump_pos + 2] = pc_be[1];
    code[revert_jump_pos_2 + 1] = pc_be[0];
    code[revert_jump_pos_2 + 2] = pc_be[1];
    code
}

/// Minimal ERC-20 bytecode supporting `balanceOf(address)` (`0x70a08231`) and
/// `transfer(address,uint256)` (`0xa9059cbb`) using slot `uint256(uint160(account))`.
fn build_minimal_erc20_code() -> Vec<u8> {
    let mut code = Vec::new();
    // sel = calldataload(0) >> 224
    code.extend_from_slice(&[0x60, 0x00, 0x35, 0x60, 0xe0, 0x1c]); // [sel]
    // if sel == 0x70a08231 -> balanceOf
    code.extend_from_slice(&[0x80, 0x63, 0x70, 0xa0, 0x82, 0x31, 0x14]);
    let j_bal = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);
    // if sel == 0xa9059cbb -> transfer
    code.extend_from_slice(&[0x63, 0xa9, 0x05, 0x9c, 0xbb, 0x14]);
    let j_xfr = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);
    // default revert
    let revert_pc = code.len() as u16;
    code.push(0x5b);
    code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0xfd]);

    // balanceOf(address): return sload(calldataload(4))
    let bal_pc = code.len() as u16;
    code.push(0x5b);
    code.extend_from_slice(&[0x60, 0x04, 0x35, 0x54]); // sload(addr)
    code.extend_from_slice(&[0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3]); // return 32B

    // transfer(address to, uint256 amt):
    let xfr_pc = code.len() as u16;
    code.push(0x5b);
    // from_bal = sload(caller); amt = calldataload(0x24)
    code.extend_from_slice(&[0x60, 0x24, 0x35]); // [amt]
    code.extend_from_slice(&[0x33, 0x54]); // [amt, from_bal]
    // if from_bal < amt => revert (LT pops a=top=from_bal, b=amt => from_bal < amt)
    code.extend_from_slice(&[0x81, 0x81, 0x10]); // wait: DUP2(amt), DUP2(from_bal), LT => (from_bal < amt)!
    // Verify stack: [amt, from_bal] -> DUP2 -> [amt, from_bal, amt] -> DUP2 -> [amt, from_bal, amt, from_bal] -> LT(from_bal, amt)
    let j_rev = code.len();
    code.extend_from_slice(&[0x61, 0x00, 0x00, 0x57]);
    // new_from = from_bal - amt -> sstore(caller, new_from)
    // Stack: [amt, from_bal] (top=from_bal) -> DUP2(amt), SWAP1 -> [amt, amt, from_bal] -> SUB(from_bal - amt)
    code.extend_from_slice(&[0x81, 0x90, 0x03, 0x33, 0x55]); // [amt]
    // to = calldataload(0x04); new_to = sload(to) + amt; sstore(to, new_to)
    code.extend_from_slice(&[0x60, 0x04, 0x35, 0x80, 0x54, 0x82, 0x01, 0x90, 0x55]); // [amt]
    // return true (1)
    code.extend_from_slice(&[0x60, 0x01, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3]);

    let patch = |buf: &mut Vec<u8>, pos: usize, pc: u16| {
        let be = pc.to_be_bytes();
        buf[pos + 1] = be[0];
        buf[pos + 2] = be[1];
    };
    patch(&mut code, j_bal, bal_pc);
    patch(&mut code, j_xfr, xfr_pc);
    patch(&mut code, j_rev, revert_pc);
    code
}

/// Seeds a memory-only `RevmCoreInner` with real BotVM v5 + real WETH + synthetic test contracts
/// at `SYNTH_PARENT_HASH` (block `26_708_683`).
fn seed_synthetic_revm_with_real_botvm_v5(
    extra_accounts: &[SyntheticAccountSpec],
) -> Result<Arc<RevmCoreInner>, String> {
    let (botvm_code, weth_code, botvm_slots) = load_real_botvm_v5_and_weth_from_sqlite()?;
    let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?);

    let mut accounts = Vec::new();
    let mut bytecodes = Vec::new();
    let mut storages = Vec::new();

    let mut add_acct = |addr: Address,
                        nonce: u64,
                        balance: U256,
                        code_opt: Option<&[u8]>,
                        slots: &[(U256, U256)]|
     -> Result<(), String> {
        let code_hash = match code_opt {
            Some(c) if !c.is_empty() => {
                let h = keccak256(c);
                let compact = encode_compact_bytecode(c);
                let bc = decode_compact_bytecode(&compact)
                    .map_err(|e| format!("decode_compact_bytecode: {e}"))?;
                bytecodes.push((h, bc));
                h
            }
            _ => alloy_primitives::KECCAK256_EMPTY,
        };
        let acct = RethAccount {
            nonce,
            balance,
            code_hash,
        };
        accounts.push((addr, Some(acct.to_account_info())));
        for &(slot, val) in slots {
            storages.push(((addr, slot), val));
        }
        Ok(())
    };

    // Real BotVM v5 executor
    add_acct(
        BOTVM_EXECUTOR,
        1,
        U256::ZERO,
        Some(&botvm_code),
        &botvm_slots,
    )?;
    // Real EOA owner with 50 ETH (zero code!)
    add_acct(
        BOTVM_OWNER,
        10,
        U256::from(50_000_000_000_000_000_000u128),
        None,
        &[],
    )?;
    // Coinbase account
    add_acct(TITAN_COINBASE, 0, U256::ZERO, None, &[])?;

    // Real WETH contract with 100,000 ETH backing + balances for all pools + small executor seed
    let mut weth_slots = vec![
        (
            weth_balance_slot(BOTVM_EXECUTOR),
            U256::from(1_000_000_000_000_000u64),
        ),
        (
            weth_balance_slot(MOCK_POOL_A),
            U256::from(10_000_000_000_000_000_000_000u128),
        ),
        (
            weth_balance_slot(MOCK_POOL_B),
            U256::from(10_000_000_000_000_000_000_000u128),
        ),
        (
            weth_balance_slot(MOCK_POOL_WHALE),
            U256::from(10_000_000_000_000_000_000_000u128),
        ),
        (
            weth_balance_slot(MOCK_CLAIM_EXIT_POOL),
            U256::from(10_000_000_000_000_000_000_000u128),
        ),
    ];
    for (addr, _, _, _) in extra_accounts {
        if *addr != WETH_ADDRESS {
            weth_slots.push((
                weth_balance_slot(*addr),
                U256::from(10_000_000_000_000_000_000_000u128),
            ));
        }
    }
    add_acct(
        WETH_ADDRESS,
        1,
        U256::from(100_000_000_000_000_000_000_000u128),
        Some(&weth_code),
        &weth_slots,
    )?;

    for (addr, bal, code_opt, slots) in extra_accounts {
        add_acct(*addr, 1, *bal, code_opt.as_deref(), slots)?;
    }

    revm.state_db().seed_verified_block_state(
        26_708_683,
        SYNTH_PARENT_HASH,
        accounts,
        storages,
        bytecodes,
        &[(26_708_683, SYNTH_PARENT_HASH)],
    );
    Ok(revm)
}

fn default_synth_target_env(base_fee: u64) -> WireTargetEnv {
    WireTargetEnv {
        number: 26_708_684,
        timestamp: 1_798_217_600,
        gas_limit: 36_000_000,
        base_fee_per_gas: base_fee,
        fee_recipient: TITAN_COINBASE,
        prevrandao: None,
        excess_blob_gas: 0,
    }
}

fn default_settlement_ctx(
    parent_hash: B256,
    target_env: WireTargetEnv,
    next_base_fee_wei: u128,
    base_r3a_overrides: Vec<WireMdbxAccountOverride>,
    cancel_flag: Option<Arc<AtomicBool>>,
    now_ms: u64,
) -> SettlementExecutionContext {
    SettlementExecutionContext {
        chain_id: 1,
        stream_name: "titan-eu".to_string(),
        connection_epoch: 1,
        seq: 100,
        target_block: target_env.number,
        parent_block: target_env.number.saturating_sub(1),
        head_hash: parent_hash,
        graph_generation: 1,
        execution_epoch: 1,
        logical_replacement_uuid: format!("state-stream:titan-eu:{}", target_env.number),
        cancel_gen: 0,
        revision: 1,
        wave_index: 1,
        executor_address: BOTVM_EXECUTOR,
        owner_address: BOTVM_OWNER,
        nonce: 10,
        next_base_fee_wei,
        wallet_balance_wei: Some(U256::from(50_000_000_000_000_000_000u128)),
        target_env,
        blob_base_fee: None,
        base_r3a_overrides,
        forbidden_r2_harness_addresses: vec![RECORDER_HARNESS],
        required_code_bundle_ids: Vec::new(),
        quote_expiry_ms: now_ms + 100_000,
        frame_deadline_ms: now_ms + 100_000,
        received_at_ms: now_ms,
        eval_started_at_ms: now_ms + 1,
        cancel_flag,
    }
}

/// Compiles a selector-native leg runtime program for BOTH UniV3 (`0x128acb08`, supplying
/// `descriptor.token0/token1` & `route.direction`) AND PropAMM families (`0xe24f0884`, `0x9908fc8b`).
#[allow(clippy::too_many_arguments)]
fn compile_stage0_leg_runtime_program(
    catalog: &SelectorNativeCatalog,
    selector: &str,
    pool_address: Address,
    token_in: Address,
    token_out: Address,
    executor: Address,
    source_block_number: u64,
    source_block_hash: B256,
    graph_generation: u64,
    preferred_program_id: Option<&str>,
) -> Result<Vec<u8>, String> {
    let sel_lower = selector.trim().to_ascii_lowercase();
    let family = catalog
        .families
        .get(&sel_lower)
        .ok_or_else(|| format!("selector family not found: {sel_lower}"))?;
    let exec_progs = family.execution_programs();
    if exec_progs.is_empty() {
        return Err(format!("selector {sel_lower} has no execution programs"));
    }

    let pool_str = format!("{pool_address:#x}");
    let tin_str = format!("{token_in:#x}");
    let tout_str = format!("{token_out:#x}");
    let exec_str = format!("{executor:#x}");
    let (token0, token1, direction) = if token_in < token_out {
        (tin_str.clone(), tout_str.clone(), "zero-for-one")
    } else {
        (tout_str.clone(), tin_str.clone(), "one-for-zero")
    };

    let mut route_obj = IndexMap::new();
    route_obj.insert("tokenIn".into(), DeclVal::String(tin_str.clone()));
    route_obj.insert("tokenOut".into(), DeclVal::String(tout_str.clone()));
    route_obj.insert("target".into(), DeclVal::String(pool_str.clone()));
    route_obj.insert("pool".into(), DeclVal::String(pool_str.clone()));
    route_obj.insert("direction".into(), DeclVal::String(direction.to_string()));

    let mut desc_obj = IndexMap::new();
    desc_obj.insert("pool".into(), DeclVal::String(pool_str.clone()));
    desc_obj.insert("tokenIn".into(), DeclVal::String(tin_str));
    desc_obj.insert("tokenOut".into(), DeclVal::String(tout_str));
    desc_obj.insert("token0".into(), DeclVal::String(token0));
    desc_obj.insert("token1".into(), DeclVal::String(token1));

    let mut source_obj = IndexMap::new();
    source_obj.insert(
        "number".into(),
        DeclVal::Number(source_block_number as f64),
    );
    source_obj.insert(
        "generation".into(),
        DeclVal::Number(graph_generation as f64),
    );
    source_obj.insert(
        "hash".into(),
        DeclVal::String(format!("{source_block_hash:#x}")),
    );

    let mut input = IndexMap::new();
    input.insert("executor".into(), DeclVal::String(exec_str.clone()));
    input.insert("recipient".into(), DeclVal::String(exec_str));
    input.insert("target".into(), DeclVal::String(pool_str));
    input.insert("minAmountOut".into(), DeclVal::BigInt(BigInt::from(0u8)));
    input.insert("externalRecipient".into(), DeclVal::Bool(false));
    input.insert("directSettlement".into(), DeclVal::Bool(false));
    input.insert("deferredSettlement".into(), DeclVal::Bool(false));
    input.insert("settlementRequested".into(), DeclVal::Bool(false));
    input.insert("route".into(), DeclVal::Object(route_obj));
    input.insert("descriptor".into(), DeclVal::Object(desc_obj));
    input.insert("source".into(), DeclVal::Object(source_obj));
    let mut ordered = Vec::with_capacity(exec_progs.len());
    if let Some(pref) = preferred_program_id {
        for p in &exec_progs {
            if p.program_id == pref {
                ordered.push(*p);
            }
        }
    }
    for p in &exec_progs {
        if preferred_program_id != Some(p.program_id.as_str()) {
            ordered.push(*p);
        }
    }

    let opts = DeclarativeExecutionOptions::default();
    let mut last_err = String::new();
    for prog in ordered {
        match CompiledSelectorProgramRuntime::compile(family, prog)
            .and_then(|rt| rt.build_execution_program(&input, Some(&opts)))
            .and_then(|p| p.bytes())
        {
            Ok(bytes) if !bytes.is_empty() => return Ok(bytes),
            Ok(_) => last_err = format!("program {} produced empty bytes", prog.program_id),
            Err(e) => last_err = format!("program {}: {e}", prog.program_id),
        }
    }
    Err(format!(
        "failed to compile selector leg {sel_lower} on {pool_address:#x}: {last_err}"
    ))
}

struct MapExecutionLegSession {
    executor: String,
    legs: HashMap<String, CompiledExecutionLeg>,
}

impl ExecutionLegSession for MapExecutionLegSession {
    fn executor(&self) -> &str {
        &self.executor
    }

    fn is_prepared(&self, edge_id: &str) -> bool {
        self.legs.contains_key(edge_id)
    }

    fn prepare_edges(&self, edge_ids: &[String]) -> Result<usize, String> {
        Ok(edge_ids
            .iter()
            .filter(|e| self.legs.contains_key(e.as_str()))
            .count())
    }

    fn execution_variant_ids(&self, _edge_id: &str) -> Vec<String> {
        Vec::new()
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

struct Stage0WinningFrameRecord {
    stream_name: String,
    parent_block: u64,
    parent_block_hash: B256,
    target_block: u64,
    frame: StreamFrameSnapshot,
    winning_edge_ids: Vec<String>,
    winning_amount_in_weth: U256,
    winning_gross_profit_wei: U256,
    winning_coinbase_bid_wei: U256,
    winning_expected_net_profit_wei: U256,
    winning_gas_used: u64,
    cycle_amounts: Vec<(U256, String, U256, u64, String)>, // (amount, status, gross, gas, phase)
}

fn load_stage0_winning_frame(
    jsonl_path: &str,
    target_seq: u64,
) -> Result<Stage0WinningFrameRecord, String> {
    let f = File::open(jsonl_path).map_err(|e| format!("open {jsonl_path}: {e}"))?;
    let reader = BufReader::new(f);
    let mut frame_opt: Option<StreamFrameSnapshot> = None;
    let mut parent_block = 0u64;
    let mut parent_block_hash = B256::ZERO;
    let mut target_block = 0u64;
    let mut stream_name = String::new();
    let mut winning_edge_ids = Vec::new();
    let mut winning_amount_in_weth = U256::ZERO;
    let mut winning_gross_profit_wei = U256::ZERO;
    let mut winning_coinbase_bid_wei = U256::ZERO;
    let mut winning_expected_net_profit_wei = U256::ZERO;
    let mut winning_gas_used = 0u64;
    let mut cycle_amounts = Vec::new();

    for line in reader.lines() {
        let line = line.map_err(|e| format!("read line: {e}"))?;
        if !line.contains(&format!("\"seq\":{target_seq}")) {
            continue;
        }
        let v: Value = serde_json::from_str(&line).map_err(|e| format!("json: {e}"))?;
        if v.get("seq").and_then(Value::as_u64) != Some(target_seq) {
            continue;
        }
        match v.get("type").and_then(Value::as_str) {
            Some("frame") => {
                stream_name = v
                    .get("streamName")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                parent_block = v.get("parentBlock").and_then(Value::as_u64).unwrap_or(0);
                if let Some(h) = v.get("parentBlockHash").and_then(Value::as_str) {
                    parent_block_hash = h.parse().map_err(|e| format!("hash: {e}"))?;
                }
                if let Some(fr_val) = v.get("frame") {
                    let mut merged_state_diff: BTreeMap<String, BTreeMap<String, String>> =
                        BTreeMap::new();
                    if let Some(msd) = fr_val.get("mergedStateDiff").and_then(Value::as_object) {
                        for (addr, slots_val) in msd {
                            if let Some(slots_obj) = slots_val.as_object() {
                                let mut inner = BTreeMap::new();
                                for (k, val) in slots_obj {
                                    if let Some(s) = val.as_str() {
                                        inner.insert(k.clone(), s.to_string());
                                    }
                                }
                                merged_state_diff.insert(addr.clone(), inner);
                            }
                        }
                    }
                    let fr = StreamFrameSnapshot {
                        stream_name: fr_val
                            .get("streamName")
                            .and_then(Value::as_str)
                            .unwrap_or(&stream_name)
                            .to_string(),
                        ws_url: fr_val
                            .get("wsUrl")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                        connection_epoch: fr_val
                            .get("connectionEpoch")
                            .and_then(Value::as_u64)
                            .unwrap_or(1),
                        seq: target_seq,
                        target_block: fr_val.get("targetBlock").and_then(Value::as_u64),
                        target_slot: fr_val.get("targetSlot").and_then(Value::as_u64),
                        fee_recipient: fr_val
                            .get("feeRecipient")
                            .and_then(Value::as_str)
                            .map(ToString::to_string),
                        has_trusted_metadata: true,
                        received_at_ms: fr_val
                            .get("receivedAtMs")
                            .and_then(Value::as_f64)
                            .unwrap_or(0.0),
                        earliest_expires_at_ms: fr_val
                            .get("earliestExpiresAtMs")
                            .and_then(Value::as_f64)
                            .unwrap_or(0.0),
                        active_venue_count: 0,
                        venues: Vec::new(),
                        priced_addresses: Vec::new(),
                        state_diff_addresses: Vec::new(),
                        withdrawn_addresses: Vec::new(),
                        conflicting_addresses: Vec::new(),
                        merged_state_diff,
                        state_diff_digest: String::new(),
                        slot_count: 0,
                        venue_input_digests: None,
                    };
                    frame_opt = Some(fr);
                }
            }
            Some("frame_lifecycle") => {
                target_block = v.get("targetBlock").and_then(Value::as_u64).unwrap_or(0);
                if let Some(ww) = v.get("winningWave") {
                    if let Some(arr) = ww.get("edgeIds").and_then(Value::as_array) {
                        winning_edge_ids = arr
                            .iter()
                            .filter_map(Value::as_str)
                            .map(ToString::to_string)
                            .collect();
                    }
                    let parse_u = |k: &str| -> U256 {
                        ww.get(k)
                            .and_then(Value::as_str)
                            .and_then(|s| U256::from_str_radix(s, 10).ok())
                            .unwrap_or(U256::ZERO)
                    };
                    winning_amount_in_weth = parse_u("amountInWeth");
                    winning_gross_profit_wei = parse_u("grossProfitWei");
                    winning_coinbase_bid_wei = parse_u("coinbaseBidWei");
                    winning_expected_net_profit_wei = parse_u("expectedNetProfitWei");
                    winning_gas_used = ww
                        .get("gasUsed")
                        .and_then(Value::as_str)
                        .and_then(|s| s.parse::<u64>().ok())
                        .unwrap_or(0);
                }
                let target_set: BTreeSet<&str> =
                    winning_edge_ids.iter().map(String::as_str).collect();
                if let Some(ces) = v
                    .get("recordingFacts")
                    .and_then(|rf| rf.get("cycleExecutions"))
                    .and_then(Value::as_array)
                {
                    for ce in ces {
                        let ce_set: BTreeSet<&str> = ce
                            .get("edgeIds")
                            .and_then(Value::as_array)
                            .map(|a| a.iter().filter_map(Value::as_str).collect())
                            .unwrap_or_default();
                        if ce_set == target_set && !target_set.is_empty() {
                            if let Some(amts) = ce.get("amounts").and_then(Value::as_array) {
                                for a in amts {
                                    let amt = a
                                        .get("amountInRaw")
                                        .and_then(Value::as_str)
                                        .and_then(|s| U256::from_str_radix(s, 10).ok())
                                        .unwrap_or(U256::ZERO);
                                    let st = a
                                        .get("status")
                                        .and_then(Value::as_str)
                                        .unwrap_or("")
                                        .to_string();
                                    let gross = a
                                        .get("grossProfitWeth")
                                        .and_then(Value::as_str)
                                        .and_then(|s| U256::from_str_radix(s, 10).ok())
                                        .unwrap_or(U256::ZERO);
                                    let gas = a
                                        .get("gasUsed")
                                        .and_then(Value::as_str)
                                        .and_then(|s| s.parse::<u64>().ok())
                                        .unwrap_or(0);
                                    let ph = a
                                        .get("phase")
                                        .and_then(Value::as_str)
                                        .unwrap_or("")
                                        .to_string();
                                    cycle_amounts.push((amt, st, gross, gas, ph));
                                }
                            }
                            break;
                        }
                    }
                }
            }
            _ => {}
        }
    }

    let frame = frame_opt.ok_or_else(|| format!("frame seq={target_seq} not found"))?;
    Ok(Stage0WinningFrameRecord {
        stream_name,
        parent_block,
        parent_block_hash,
        target_block,
        frame,
        winning_edge_ids,
        winning_amount_in_weth,
        winning_gross_profit_wei,
        winning_coinbase_bid_wei,
        winning_expected_net_profit_wei,
        winning_gas_used,
        cycle_amounts,
    })
}

// ============================================================================
// Fact-Gate 1: All 3 `/rust-anything`-Gated Pure Cores (`0 wei` exact, 0 serde_json::Value)
// ============================================================================

#[test]
fn fact_gate_1_all_3_rust_anything_pure_cores_0_wei_parity_and_zero_json() -> Result<(), String> {
    // 1. Source audit: ZERO `serde_json::Value`, ZERO `unsafe`, ZERO `SystemTime::now()`, ZERO `napi`
    //    in all 3 `/rust-anything`-gated pure core files!
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    for rel in [
        "src/settlement/coinbase_bribe.rs",
        "src/settlement/execution_settlement.rs",
        "src/settlement/disjoint_cycle_packer.rs",
    ] {
        let src = std::fs::read_to_string(manifest_dir.join(rel))
            .map_err(|e| format!("read {rel}: {e}"))?;
        let code_lines: String = src
            .lines()
            .filter(|l| {
                let t = l.trim_start();
                !t.starts_with("//")
            })
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            src.contains("#![forbid(unsafe_code)]"),
            "{rel} must forbid unsafe_code"
        );
        assert!(
            !code_lines.contains("serde_json"),
            "{rel} must contain ZERO serde_json::Value!"
        );
        assert!(
            !code_lines.contains("SystemTime::now"),
            "{rel} must contain ZERO SystemTime::now()!"
        );
        assert!(
            !code_lines.contains(concat!("na", "pi::")),
            "{rel} must contain ZERO napi dependencies!"
        );
    }

    // 2. `coinbase_bribe`: exact CREATE2 Tipper address & 0x17 on-chain floor formula
    assert_eq!(
        coinbase_tipper_address_checksum(),
        "0xEC1d7C1DF5EC71cA4EaA98a9404b6A24BF52DbCa"
    );
    let inner_script = vec![0x01u8, 0xaa, 0xbb, 0xcc];
    let raw_cd = build_raw_execute_calldata_hex(&inner_script);
    let dyn_params = DynamicWethSweepParams {
        gas_budget_floor_wei: BigInt::from(37_076_806_686_738u64),
        base_billed_gas: BigInt::from(380_198u64),
        expected_inner_gas: BigInt::from(355_198u64),
        min_net_profit_wei: BigInt::from(1_000_000_000_000u64),
        share_bps: BigInt::from(9_900u64),
    };
    let encoded_0x17 = build_dynamic_weth_sweep_calldata(
        &raw_cd,
        &dyn_params,
        Some(&BigInt::from(77_080_383_912_426u64)),
        Some(&BigInt::from(39_003_577_225_688u64)),
        Some(true),
    )?;
    assert_eq!(encoded_0x17.mode, WethSweepEncodingMode::V5Dynamic0x17);
    // Exact on-chain 0x17 payout formula check at recorded bombora seq 5472 parameters:
    // base_fee = 97_519_731 wei -> 380_198 * 97_519_731 = 37_076_806_686_738
    // distributable = 77_080_383_912_426 - 37_076_806_686_738 = 40_003_577_225_688
    // ceiling = distributable - 1e12 = 39_003_577_225_688
    // raw_bid = distributable * 9900 / 10000 = 39_603_541_453_431 > ceiling -> capped at 39_003_577_225_688!
    let (onchain_bid, onchain_owner) = evaluate_dynamic_0x17_onchain_payout(
        &dyn_params,
        &BigInt::from(77_080_383_912_426u64),
        &BigInt::from(97_519_731u64),
        &BigInt::from(355_198u64),
    )
    .ok_or("0x17 on-chain formula must survive")?;
    assert_eq!(onchain_bid, BigInt::from(39_003_577_225_688u64));
    assert_eq!(
        onchain_owner,
        BigInt::from(77_080_383_912_426u64 - 39_003_577_225_688u64)
    );
    // Below floor + min_net -> MUST revert (return None)!
    assert!(evaluate_dynamic_0x17_onchain_payout(
        &dyn_params,
        &BigInt::from(38_076_806_686_737u64),
        &BigInt::from(97_519_731u64),
        &BigInt::from(355_198u64),
    )
    .is_none());

    // 3. `execution_settlement`: 0 wei exact parity vs Stage 0 `7C-v5` winning waves!
    // Vector A: bombora seq 5472 (parentBlock 26708697 -> targetBlock 26708698)
    let bombora_settled = evaluate_verified_settlement(
        &ExecutionPaymentInput {
            profit_token: WETH_ADDRESS_HEX.into(),
            weth_input: WethPaymentInput {
                raw_swap_gas_used: BigInt::from(355_198u64),
                next_base_fee: BigInt::from(97_519_731u64),
                gross_profit_weth: BigInt::from(77_080_383_912_426u64),
                simulated_profit_weth: None,
                min_net_profit_wei: BigInt::from(1_000_000_000_000u64),
                bribe_bps: BigInt::from(9_900u64),
                wallet_balance: BigInt::from(10_000_000_000_000_000_000u128),
                wallet_floor_wei: None,
                pre_weth_balance: Some(BigInt::from(0u8)),
                execute_calldata_hex: raw_cd.clone(),
                native_sweep_supported: true,
                fast_v3_sweep_supported: true,
                dynamic_share_sweep_supported: Some(true),
                prefer_dynamic_share_sweep: Some(true),
                pre_refund_inner_gas_used: None,
                share_bps: None,
                allow_priority_fee_auto_select: Some(true),
                use_raw_entry: Some(true),
                require_dynamic_share_sweep: Some(false),
                multi_cycle_survival: None,
            },
        },
        Some(&BigInt::from(10_000_000_000_000_000_000u128)),
    )?;
    let VerifiedSettlementOutcome::Ok(bombora_dec) = bombora_settled else {
        return Err("bombora seq 5472 settlement failed".into());
    };
    assert_eq!(
        bombora_dec.total_gas_used,
        BigInt::from(355_198u64 + DYNAMIC_WETH_SWEEP_GAS_OVERHEAD)
    );
    assert_eq!(
        bombora_dec.coinbase_bid_wei,
        BigInt::from(39_003_577_225_688u64),
        "0 wei parity mismatch on bombora seq 5472 coinbaseBidWei"
    );
    assert_eq!(
        bombora_dec.expected_net_profit_wei,
        BigInt::from(1_000_000_000_000u64),
        "0 wei parity mismatch on bombora seq 5472 expectedNetProfitWei"
    );

    // Vector B: titan-eu seq 8135 (parentBlock 26708720 -> targetBlock 26708721)
    // nextBaseFee = 146_000_000? Let's verify exact base fee from SQLite header 26708720!
    let sqlite = OfflineSqliteStateFixture::open_readonly(STAGE0_SQLITE_FIXTURE, 26_708_683)?;
    let hdr_8135 = sqlite.read_header(26_708_720)?;
    let revm_tmp = RevmCoreInner::new_memory_only_inproc(1)?;
    let next_bf_8135 = revm_tmp
        .read_head_next_base_fee_inproc(
            hdr_8135.base_fee_per_gas as u128,
            hdr_8135.gas_used,
            hdr_8135.gas_limit,
        )
        .ok_or("failed to compute next_base_fee for block 26708720")?;
    let titan_settled = evaluate_verified_settlement(
        &ExecutionPaymentInput {
            profit_token: WETH_ADDRESS_HEX.into(),
            weth_input: WethPaymentInput {
                raw_swap_gas_used: BigInt::from(376_513u64),
                next_base_fee: u256_to_bigint(next_bf_8135),
                gross_profit_weth: BigInt::from(310_425_489_115_933u64),
                simulated_profit_weth: None,
                min_net_profit_wei: BigInt::from(1_000_000_000_000u64),
                bribe_bps: BigInt::from(9_900u64),
                wallet_balance: BigInt::from(10_000_000_000_000_000_000u128),
                wallet_floor_wei: None,
                pre_weth_balance: Some(BigInt::from(0u8)),
                execute_calldata_hex: raw_cd.clone(),
                native_sweep_supported: true,
                fast_v3_sweep_supported: true,
                dynamic_share_sweep_supported: Some(true),
                prefer_dynamic_share_sweep: Some(true),
                pre_refund_inner_gas_used: None,
                share_bps: None,
                allow_priority_fee_auto_select: Some(true),
                use_raw_entry: Some(true),
                require_dynamic_share_sweep: Some(false),
                multi_cycle_survival: None,
            },
        },
        Some(&BigInt::from(10_000_000_000_000_000_000u128)),
    )?;
    let VerifiedSettlementOutcome::Ok(titan_dec) = titan_settled else {
        return Err("titan-eu seq 8135 settlement failed".into());
    };
    assert_eq!(titan_dec.total_gas_used, BigInt::from(401_513u64));
    assert_eq!(
        titan_dec.coinbase_bid_wei,
        BigInt::from(249_288_952_054_376u64),
        "0 wei parity mismatch on titan-eu seq 8135 coinbaseBidWei"
    );
    assert_eq!(
        titan_dec.expected_net_profit_wei,
        BigInt::from(2_518_070_222_772u64),
        "0 wei parity mismatch on titan-eu seq 8135 expectedNetProfitWei"
    );

    // 4. `disjoint_cycle_packer`: 0x16 packing + conflict exclusion + Gate 2 survival pass & fail
    let mk_cand = |idx: i64, res: &[&str], gross: u128, net: u128, gas: u64| PackableCycleCandidate {
        cycle_index: idx,
        edge_ids: vec![format!("e-{idx}-1"), format!("e-{idx}-2")],
        conflict_resources: res.iter().map(|s| s.to_string()).collect(),
        prop_amm_legs: Vec::new(),
        flashloan_borrow: None,
        profit_token: WETH_ADDRESS_HEX.into(),
        amount_in_weth: BigInt::from(1_000_000_000_000_000_000u128),
        gross_profit_weth: BigInt::from(gross),
        est_net_wei: BigInt::from(net),
        gas_used: BigInt::from(gas),
        pre_refund_inner_gas_used: Some(BigInt::from(gas)),
        standalone_tx_gas_measured: Some(true),
        execute_calldata_hex: raw_cd.clone(),
    };
    let cands = vec![
        mk_cand(0, &["pool:a", "curve:underlying:shared"], 50_000_000_000_000_000, 45_000_000_000_000_000, 180_000),
        // Shares Curve extra resource -> MUST be excluded!
        mk_cand(1, &["pool:c", "curve:underlying:shared"], 40_000_000_000_000_000, 35_000_000_000_000_000, 170_000),
        // Disjoint -> MUST be selected!
        mk_cand(2, &["pool:b"], 30_000_000_000_000_000, 26_000_000_000_000_000, 160_000),
    ];
    let selected = select_disjoint_weth_cycles(true, true, true, &cands, Some(0))
        .ok_or("expected 2 disjoint cycles")?;
    assert_eq!(selected.len(), 2);
    assert_eq!(selected[0].cycle_index, 0);
    assert_eq!(selected[1].cycle_index, 2);
    let packed = build_packed_multi_cycle_payload(&selected, true)?;
    // Verify 0x15 profit delta guard wraps 0x16 TRY_SUBSCRIPT
    assert_eq!(packed.packed_script[0], 0x15);
    assert_eq!(packed.packed_script[33], BOTVM_TRY_SUBSCRIPT_OPCODE);

    // Gate 2 PASS with ample primary profit
    let pass_eval = evaluate_packed_multi_cycle_settlement(&EvaluatePackedMultiCycleInput {
        payload: packed.clone(),
        packed_gross_weth: BigInt::from(80_000_000_000_000_000u128),
        packed_billed_tx_gas: BigInt::from(360_000u64),
        packed_pre_refund_inner_gas: Some(BigInt::from(350_000u64)),
        pre_weth_balance: Some(BigInt::from(0u8)),
        primary_single_bid_wei: BigInt::from(45_000_000_000_000_000u128),
        primary_single_net_wei: BigInt::from(450_000_000_000_000u128),
        next_base_fee: BigInt::from(10_000_000_000u64),
        min_net_profit_wei: BigInt::from(1_000_000_000_000u64),
        bribe_bps: BigInt::from(9_900u64),
        wallet_balance: BigInt::from(10_000_000_000_000_000_000u128),
        wallet_floor_wei: None,
        executor_address: format!("{BOTVM_EXECUTOR:#x}"),
        owner_address: format!("{BOTVM_OWNER:#x}"),
        native_sweep_supported: true,
        fast_v3_sweep_supported: true,
        use_raw_entry: Some(true),
        primary_single_input: None,
    })?;
    assert!(pass_eval.is_some(), "Gate 1/2/3 must pass for ample disjoint bundle");

    // Gate 2 FAIL when high base fee makes primary unable to survive secondary worst-case OOG burn!
    let fail_eval = evaluate_packed_multi_cycle_settlement(&EvaluatePackedMultiCycleInput {
        payload: packed,
        packed_gross_weth: BigInt::from(80_000_000_000_000_000u128),
        packed_billed_tx_gas: BigInt::from(360_000u64),
        packed_pre_refund_inner_gas: Some(BigInt::from(350_000u64)),
        pre_weth_balance: Some(BigInt::from(0u8)),
        primary_single_bid_wei: BigInt::from(1_000_000_000_000u128),
        primary_single_net_wei: BigInt::from(1_000_000_000_000u128),
        next_base_fee: BigInt::from(120_000_000_000u64), // 120 gwei: worst_primary_alone > 50mETH!
        min_net_profit_wei: BigInt::from(1_000_000_000_000u64),
        bribe_bps: BigInt::from(9_900u64),
        wallet_balance: BigInt::from(10_000_000_000_000_000_000u128),
        wallet_floor_wei: None,
        executor_address: format!("{BOTVM_EXECUTOR:#x}"),
        owner_address: format!("{BOTVM_OWNER:#x}"),
        native_sweep_supported: true,
        fast_v3_sweep_supported: true,
        use_raw_entry: Some(true),
        primary_single_input: None,
    })?;
    assert!(
        fail_eval.is_none(),
        "Gate 2 worst-case survival guard MUST reject bundle when primary cannot survive secondary OOG burn"
    );

    Ok(())
}

// ============================================================================
// Fact-Gate 2: Real Stage 0 `7C-v5` Offline SQLite `0 wei` REVM Parity + Settlement
// ============================================================================

#[test]
fn fact_gate_2_stage0_offline_sqlite_0_wei_revm_parity_and_settlement() -> Result<(), String> {
    let clock = VirtualClock::new(1_798_217_730_000);
    let sel_root = selector_native_root();
    let ready_rt = load_ready_runtime(
        Path::new(SEALED_PKG_DIR),
        &sel_root,
        &SealedPackageLoadOptions {
            expected_release_sha256: Some(EXPECTED_RELEASE_SHA256.into()),
            require_all_listed_release_files: false,
            enforce_touch_engine_fingerprint: None,
        },
        &clock,
    )?;
    let selector_catalog = SelectorNativeCatalog::load_from_dir(&sel_root)?;
    let sqlite = OfflineSqliteStateFixture::open_readonly(STAGE0_SQLITE_FIXTURE, 26_708_683)?;
    let (botvm_code, _, _) = load_real_botvm_v5_and_weth_from_sqlite()?;
    let botvm_code_hex = format!("0x{}", hex::encode(&botvm_code));

    // Verify BOTH real Stage 0 mainnet winning frames across 26708683..26708787 (0 Alchemy CU!):
    // 1. bombora seq 5472 (block 26708697 -> 26708698, UniV3 WETH->WBTC + PropAMM 0xe24f0884 WBTC->WETH)
    // 2. titan-eu seq 8135 (block 26708720 -> 26708721, UniV3 WETH->USDC + PropAMM 0x9908fc8b USDC->WETH)
    for (jsonl_path, seq) in [(STAGE0_FRAMES_0031, 5472u64), (STAGE0_FRAMES_0047, 8135u64)] {
        let rec = load_stage0_winning_frame(jsonl_path, seq)?;
        assert_eq!(rec.winning_edge_ids.len(), 2);
        let hdr = sqlite.read_header(rec.parent_block)?;
        assert_eq!(hdr.block_hash, rec.parent_block_hash);

        // Compile BOTH legs through real `SelectorNativeCatalog` + `BackrunRouteCompiler` + `CycleTemplateCache`!
        let mut leg_map: HashMap<String, CompiledExecutionLeg> = HashMap::new();
        let mut route_descs: Vec<RouteEdgeDescriptor> = Vec::new();
        let mut seed_addresses: Vec<Address> = vec![BOTVM_EXECUTOR, BOTVM_OWNER, WETH_ADDRESS];

        for eid in &rec.winning_edge_ids {
            let &idx = ready_rt
                .topology
                .static_topology
                .edge_index_by_id
                .get(eid)
                .ok_or_else(|| format!("missing edge {eid} in topology"))?;
            let meta = &ready_rt.topology.edge_meta[idx];
            let pref_pid = ready_rt
                .topology
                .program_bindings
                .get(eid)
                .and_then(|b| b.program_id.as_deref());
            let prog = compile_stage0_leg_runtime_program(
                &selector_catalog,
                &meta.selector,
                meta.pool_address,
                meta.token_in,
                meta.token_out,
                BOTVM_EXECUTOR,
                hdr.block_number,
                hdr.block_hash,
                1,
                pref_pid,
            )?;
            let prog_hex = format!("0x{}", hex::encode(&prog));
            leg_map.insert(
                eid.clone(),
                CompiledExecutionLeg {
                    token_in: format!("{:#x}", meta.token_in),
                    token_out: format!("{:#x}", meta.token_out),
                    program: prog,
                    program_hex: prog_hex,
                    input_mode: None,
                    is_dynamic_signed: false,
                    used_rate_fallback: false,
                    variant_id: pref_pid.map(ToString::to_string),
                },
            );
            route_descs.push(RouteEdgeDescriptor {
                edge_id: eid.clone(),
                pool_address: format!("{:#x}", meta.pool_address),
                token_in: format!("{:#x}", meta.token_in),
                token_out: format!("{:#x}", meta.token_out),
                instance_key: meta.instance_key.clone(),
                resources: vec![meta.state_resource_key.clone()],
                conflict_resources: meta.conflict_resources.clone(),
                leaves_standing_position: false,
                is_dynamic_rfq: false,
                is_credit: false,
            });
            seed_addresses.push(meta.pool_address);
            seed_addresses.push(meta.token_in);
            seed_addresses.push(meta.token_out);
        }

        let leg_session = Arc::new(MapExecutionLegSession {
            executor: format!("{BOTVM_EXECUTOR:#x}"),
            legs: leg_map,
        });
        let template_cache = Arc::new(CycleTemplateCache::new(64));
        let mut compiler = BackrunRouteCompiler::new(
            format!("{BOTVM_EXECUTOR:#x}"),
            format!("{BOTVM_OWNER:#x}"),
            Some(botvm_code_hex.clone()),
            true,
            leg_session,
            Arc::clone(&template_cache),
        );
        for d in route_descs {
            compiler.register_edge(d);
        }
        compiler.register_funding(
            WETH_ADDRESS_HEX,
            FundingChoice::morpho_default(BigInt::from(100_000_000_000_000_000_000u128)),
        );
        let compiler = Arc::new(compiler);

        // Compile template via BackrunRouteCompiler (Hop-0 UniV3 native flash-swap!)
        let compiled_tpl = compiler
            .compile_cycle_template_only(&mev_botvm::CompileCycleTemplateInput {
                edge_ids: rec.winning_edge_ids.clone(),
                source_block_hash: format!("{:#x}", hdr.block_hash),
                compiler_authority_epoch: 1,
                already_rotated: Some(true),
                known_max_flash_amount: Some(BigInt::from(100_000_000_000_000_000_000u128)),
                known_max_flash_amount_weth: Some(BigInt::from(100_000_000_000_000_000_000u128)),
                probe_amount_in: None,
                probe_amount_in_weth: None,
                amounts: COARSE_WETH_AMOUNTS_WEI
                    .iter()
                    .map(|&a| BigInt::from(a))
                    .collect(),
                profit_tail_edge_id: None,
            })
            .ok_or_else(|| format!("compile_cycle_template_only failed for seq {seq}"))?;
        let cache_entry = compiled_tpl.to_cache_entry();
        assert!(
            template_cache.register_entry(&cache_entry)?,
            "template must register cleanly in CycleTemplateCache"
        );
        let cached_tpl = template_cache
            .get(&CycleTemplateKey {
                funding_source: compiled_tpl.funding_source.clone(),
                funding_id: compiled_tpl.funding_id.clone(),
                action_adapter_id: compiled_tpl.action_adapter_id.clone(),
                execution_adapter: compiled_tpl.execution_adapter.clone(),
                route_key: canonical_cycle_route_key(&compiled_tpl.rotated_edge_ids),
                leg_versions: compiled_tpl.leg_versions.clone(),
                block_identity: compiled_tpl.block_identity.clone(),
                max_amount_in_dec: compiled_tpl.max_amount_in.to_string(),
                compiler_authority_epoch: 1,
            })
            .ok_or("cached template lookup failed")?;

        // Build strictly R-12 clean `base_r3a_overrides` (EOA owner with zero code + frame mergedStateDiff!)
        let split = build_r3a_overrides_r12_clean(
            BOTVM_OWNER,
            BOTVM_EXECUTOR,
            &[BOTVM_OWNER, RECORDER_HARNESS],
            &[HotInternalAccountOverrideWire {
                address: format!("{BOTVM_OWNER:#x}"),
                balance: Some("10000000000000000000".into()),
                nonce: None,
                code_hex: None,
                code_bundle_id: None,
                state_clear: false,
                state_diff: Vec::new(),
                is_r2_probe_only: false,
            }],
            &[HotInternalAccountOverrideWire {
                address: format!("{BOTVM_OWNER:#x}"),
                balance: None,
                nonce: None,
                code_hex: Some("0x60006000fd".into()),
                code_bundle_id: None,
                state_clear: false,
                state_diff: Vec::new(),
                is_r2_probe_only: true,
            }],
        )?;
        let frame_diff = parse_canonical_hex_diff(&rec.frame.merged_state_diff);
        let r3a_overrides = merge_r3a_overrides_with_state_diff_r12(
            &split.base_r3a_overrides,
            &frame_diff,
            BOTVM_OWNER,
            BOTVM_EXECUTOR,
            &[RECORDER_HARNESS],
        )?;

        let revm_core = Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?);
        let next_bf = revm_core
            .read_head_next_base_fee_inproc(
                hdr.base_fee_per_gas as u128,
                hdr.gas_used,
                hdr.gas_limit,
            )
            .and_then(|v| u64::try_from(v).ok())
            .unwrap_or(hdr.base_fee_per_gas);
        let aligned_fee =
            resolve_aligned_fee_recipient(FeeRecipientSpec::DefaultCoinbase, &rec.frame);
        let fee_addr = resolve_canonical_fee_recipient_address(aligned_fee, &rec.stream_name);
        let target_env = WireTargetEnv {
            number: rec.target_block,
            timestamp: hdr.timestamp + 12,
            gas_limit: hdr.gas_limit,
            base_fee_per_gas: next_bf,
            fee_recipient: fee_addr,
            prevrandao: None,
            excess_blob_gas: 0,
        };

        // Demand-seed RevmCoreInner from read-only Stage 0 SQLite fixture for all recorded coarse + fine amounts
        // PLUS WETH.balanceOf(BOTVM_EXECUTOR) so pre/post profit balance reads are 100% seeded (0 Alchemy CU!).
        let mut seed_inputs: Vec<WireMdbxDirtyEdgeInput> = Vec::new();
        let mut bal_of_cd = vec![0x70, 0xa0, 0x82, 0x31];
        bal_of_cd.extend_from_slice(&[0u8; 12]);
        bal_of_cd.extend_from_slice(BOTVM_EXECUTOR.as_slice());
        seed_inputs.push(WireMdbxDirtyEdgeInput {
            id: Some("weth-bal-seed".into()),
            from: BOTVM_OWNER,
            to: WETH_ADDRESS,
            data: Bytes::from(bal_of_cd),
            value: U256::ZERO,
            gas_limit: 200_000,
            gas_price: Some(next_bf),
            recorder: None,
            recorder_code_bundle_id: None,
            extra_overrides: Vec::new(),
        });
        for (amt, status, _, _, _) in &rec.cycle_amounts {
            if status == "not_run" {
                continue;
            }
            if let Ok(cd) = compiled_tpl.patch_for_amount(&u256_to_bigint(*amt), None) {
                seed_inputs.push(WireMdbxDirtyEdgeInput {
                    id: Some(format!("seed-{amt}")),
                    from: BOTVM_OWNER,
                    to: BOTVM_EXECUTOR,
                    data: Bytes::from(cd),
                    value: U256::ZERO,
                    gas_limit: 5_000_000,
                    gas_price: Some(next_bf),
                    recorder: None,
                    recorder_code_bundle_id: None,
                    extra_overrides: Vec::new(),
                });
            }
        }
        let seed_stats = sqlite.demand_seed_revm_core(
            rec.parent_block,
            &revm_core,
            &target_env,
            &r3a_overrides,
            &[],
            &seed_inputs,
            &seed_addresses,
        )?;
        assert!(seed_stats.accounts_seeded > 0 && seed_stats.storage_slots_seeded > 0);

        // Execute Unified `SizingEngine::size_and_settle`!
        let packer = SettlementAndPacker::new(SettlementConfig {
            multi_cycle_packing_enabled: false,
            verify_final_sweep_on_revm: true,
            ..SettlementConfig::default()
        });
        let engine = SizingEngine::new(
            SizingEngineConfig {
                multi_cycle_packing_enabled: false,
                enable_whale_extrapolation: false,
                ..SizingEngineConfig::default()
            },
            Arc::clone(&revm_core),
            Some(Arc::clone(&compiler)),
            packer,
        );

        let sizing_req = SizingRequest {
            source: OpportunitySource::StateStream,
            chain_id: 1,
            parent_hash: hdr.block_hash,
            compiler_authority_epoch: 1,
            target_env: target_env.clone(),
            blob_base_fee: None,
            executor_address: BOTVM_EXECUTOR,
            owner_address: BOTVM_OWNER,
            base_r3a_overrides: r3a_overrides.clone(),
            forbidden_r2_harness_addresses: vec![RECORDER_HARNESS],
            required_code_bundle_ids: Vec::new(),
            cycles: vec![SizingCycleInput {
                cycle_index: 0,
                source: SizingCycleSource::CachedTemplate(Box::new(cached_tpl)),
                conflict_resources: vec!["pool:stage0".into()],
                prop_amm_legs: Vec::new(),
                dependencies: WaveDependencyVersions::default(),
                pre_balance_slot: Some(weth_balance_slot(BOTVM_EXECUTOR)),
                gas_limit: Some(5_000_000),
                standalone_tx_gas_measured: true,
                custom_coarse_amounts: None,
                per_cycle_overrides: Vec::new(),
            }],
            deadline_ms: clock.now_unix_ms() + 10_000,
            cancel_flag: Arc::new(AtomicBool::new(false)),
        };

        let settlement_ctx = default_settlement_ctx(
            hdr.block_hash,
            target_env,
            u128::from(next_bf),
            r3a_overrides,
            None,
            clock.now_unix_ms(),
        );
        let outcome = engine.size_and_settle(&sizing_req, &settlement_ctx, None, &clock)?;
        assert!(!outcome.sizing.cancelled && !outcome.sizing.stale_tip);
        assert_eq!(outcome.sizing.cycles.len(), 1);
        let cyc_rep = &outcome.sizing.cycles[0];

        // Assert EXACT 0 wei profit match at EVERY recorded Stage 0 positive coarse & fine amount!
        let mut matched_positive_points = 0usize;
        for (rec_amt, rec_status, rec_gross, _, _) in &rec.cycle_amounts {
            if rec_status != "ok" || rec_gross.is_zero() {
                continue;
            }
            if let Some(rust_tr) = cyc_rep.trials.iter().find(|t| t.amount_in_raw == *rec_amt) {
                assert!(
                    rust_tr.ok && rust_tr.status && !rust_tr.gross_profit_negative,
                    "seq {seq} amount {rec_amt} failed in Rust REVM: {:?}",
                    rust_tr.evm_error
                );
                assert_eq!(
                    rust_tr.gross_profit_abs, *rec_gross,
                    "seq {seq} 0-wei REVM parity mismatch at amount {rec_amt}: rust={} vs stage0={rec_gross}",
                    rust_tr.gross_profit_abs
                );
                matched_positive_points += 1;
            }
        }
        assert!(
            matched_positive_points >= 5,
            "seq {seq}: expected >= 5 coarse+fine 0-wei exact points matched, got {matched_positive_points}"
        );

        // Assert exact 0 wei optimal amount & winning gross profit parity vs Stage 0 `winningWave`!
        assert_eq!(
            cyc_rep.optimal_amount_in_raw, rec.winning_amount_in_weth,
            "seq {seq}: optimal amount_in mismatch vs Stage 0 winningWave"
        );
        assert_eq!(
            cyc_rep.gross_profit_weth, rec.winning_gross_profit_wei,
            "seq {seq}: 0-wei optimal gross profit mismatch vs Stage 0 winningWave"
        );

        // Assert settled `WaveCandidate` emitted with 0x17 sweep verified live on REVM!
        let settled = outcome
            .settlement
            .ok_or_else(|| format!("seq {seq}: expected settlement outcome"))?;
        let winner = settled
            .winner
            .ok_or_else(|| format!("seq {seq}: expected settled winner: {:?}", settled.rejected_reason))?;
        assert_eq!(winner.sweep_mode, Some(WethSweepEncodingMode::V5Dynamic0x17));
        assert_eq!(winner.wave_candidate.gross_profit_wei, rec.winning_gross_profit_wei);
        assert!(
            winner
                .final_sweep_verification
                .as_ref()
                .is_some_and(|v| v.ok),
            "seq {seq}: final 0x17 sweep calldata must verify cleanly on real BotVM v5 REVM"
        );
        // Verify exact 0 wei settlement math when gas matches Stage 0 measured gas
        if cyc_rep.gas_used + DYNAMIC_WETH_SWEEP_GAS_OVERHEAD == rec.winning_gas_used {
            assert_eq!(winner.wave_candidate.coinbase_bid_wei, rec.winning_coinbase_bid_wei);
            assert_eq!(
                winner.wave_candidate.net_profit_wei,
                rec.winning_expected_net_profit_wei
            );
        }
    }

    Ok(())
}

// ============================================================================
// Fact-Gate 3: `0x16` Multi-Cycle Packing + Real REVM Whole-Bundle Verification
//              + Gate 2 Survival Guard + `0x17` Floor + Wave Dependency Union
// ============================================================================

#[test]
fn fact_gate_3_0x16_packing_revm_whole_bundle_verify_gate2_and_dep_union() -> Result<(), String> {
    let clock = VirtualClock::new(1_798_217_600_000);
    let profit_a = U256::from(50_000_000_000_000_000u128); // 0.05 WETH
    let profit_b = U256::from(30_000_000_000_000_000u128); // 0.03 WETH
    let pool_a_code = build_erc20_payout_pool_code(WETH_ADDRESS, profit_a);
    let pool_b_code = build_erc20_payout_pool_code(WETH_ADDRESS, profit_b);

    let revm = seed_synthetic_revm_with_real_botvm_v5(&[
        (MOCK_POOL_A, U256::ZERO, Some(pool_a_code), Vec::new()),
        (MOCK_POOL_B, U256::ZERO, Some(pool_b_code), Vec::new()),
    ])?;

    // Build real BotVM raw execute calldata for Cycle A (Pool A) and Cycle B (Pool B)
    let call_a = encode_call(&format!("{MOCK_POOL_A:#x}"), &[0x01])?;
    let guard_a = encode_profit_delta_guard_v4(WETH_ADDRESS_HEX, &BigInt::from(1u8), &call_a)?;
    let cd_a_hex = format!("0x{}", hex::encode(build_raw_execute_calldata_bytes(&guard_a)?));

    let call_b = encode_call(&format!("{MOCK_POOL_B:#x}"), &[0x02])?;
    let guard_b = encode_profit_delta_guard_v4(WETH_ADDRESS_HEX, &BigInt::from(1u8), &call_b)?;
    let cd_b_hex = format!("0x{}", hex::encode(build_raw_execute_calldata_bytes(&guard_b)?));

    // Set up authoritative `QuoteVersionTracker` with 3 venues + untouched shared state sentinel (R-07/R-08)
    let mut tracker = QuoteVersionTracker::new();
    tracker.on_connect(1);
    let snap_frame = StreamFrameSnapshot {
        stream_name: "titan-eu".into(),
        ws_url: "wss://titan-eu.local".into(),
        connection_epoch: 1,
        seq: 1,
        target_block: Some(26_708_684),
        target_slot: Some(50_001),
        fee_recipient: Some(format!("{TITAN_COINBASE:#x}")),
        has_trusted_metadata: true,
        received_at_ms: 1_798_217_600_000.0,
        earliest_expires_at_ms: 1_798_217_700_000.0,
        active_venue_count: 3,
        venues: vec![
            StreamVenueSnapshot {
                venue_key: "maker-a".into(),
                quote_address: Some(format!("{MOCK_POOL_A:#x}")),
                maker: Some("maker-a".into()),
                priced_addresses: vec![format!("{MOCK_POOL_A:#x}")],
                state_diff_addresses: vec![format!("{MOCK_POOL_A:#x}")],
                state_diff: BTreeMap::new(),
                input_digest: "dig-a".into(),
                updated_at_ms: 1_798_217_600_000.0,
                expires_at_ms: 1_798_217_700_000.0,
            },
            StreamVenueSnapshot {
                venue_key: "maker-b".into(),
                quote_address: Some(format!("{MOCK_POOL_B:#x}")),
                maker: Some("maker-b".into()),
                priced_addresses: vec![format!("{MOCK_POOL_B:#x}")],
                state_diff_addresses: vec![format!("{MOCK_POOL_B:#x}")],
                state_diff: BTreeMap::new(),
                input_digest: "dig-b".into(),
                updated_at_ms: 1_798_217_600_000.0,
                expires_at_ms: 1_798_217_700_000.0,
            },
            StreamVenueSnapshot {
                venue_key: "maker-unused".into(),
                quote_address: Some(format!("{MOCK_POOL_WHALE:#x}")),
                maker: Some("maker-unused".into()),
                priced_addresses: vec![format!("{MOCK_POOL_WHALE:#x}")],
                state_diff_addresses: vec![format!("{MOCK_POOL_WHALE:#x}")],
                state_diff: BTreeMap::new(),
                input_digest: "dig-unused".into(),
                updated_at_ms: 1_798_217_600_000.0,
                expires_at_ms: 1_798_217_700_000.0,
            },
        ],
        priced_addresses: vec![format!("{MOCK_POOL_A:#x}"), format!("{MOCK_POOL_B:#x}")],
        state_diff_addresses: vec![format!("{MOCK_POOL_A:#x}")],
        withdrawn_addresses: Vec::new(),
        conflicting_addresses: Vec::new(),
        merged_state_diff: BTreeMap::from([(
            format!("{MOCK_POOL_A:#x}"),
            BTreeMap::from([(format!("{:#x}", B256::ZERO), format!("{:#x}", B256::repeat_byte(1)))]),
        )]),
        state_diff_digest: "0x01".into(),
        slot_count: 1,
        venue_input_digests: None,
    };
    tracker
        .apply_snapshot(&snap_frame)
        .map_err(|e| format!("tracker apply: {e:?}"))?;
    let ownership = mev_contracts::FrameEdgeOwnership {
        venue_keys_by_edge: BTreeMap::from([
            ("edge-a".to_string(), BTreeSet::from(["maker-a".to_string()])),
            ("edge-b".to_string(), BTreeSet::from(["maker-b".to_string()])),
        ]),
        priced_edge_ids: BTreeSet::from(["edge-a".to_string(), "edge-b".to_string()]),
        diff_only_edge_ids: Vec::new(),
        ever_priced_edge_ids: BTreeSet::new(),
        suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
    };
    let deps_a = resolve_wave_dependencies_from_frame(
        &["edge-a".into()],
        &ownership,
        &snap_frame,
        &BTreeSet::from([MOCK_POOL_A]),
        &tracker,
    )
    .ok_or("missing deps_a")?;
    // Include untouched shared-state address `MOCK_POOL_B` (sentinel version = 0 per R-07!)
    let deps_b = resolve_wave_dependencies_from_frame(
        &["edge-b".into()],
        &ownership,
        &snap_frame,
        &BTreeSet::from([MOCK_POOL_B]),
        &tracker,
    )
    .ok_or("missing deps_b")?;
    assert_eq!(
        deps_b.shared_state_versions.get(&format!("{MOCK_POOL_B:#x}")),
        Some(&0),
        "R-07 untouched shared-state address must carry 0 sentinel"
    );

    let candidates = vec![
        SettlementCandidateInput {
            cycle_index: 0,
            edge_ids: vec!["edge-a".into()],
            profit_token: WETH_ADDRESS,
            amount_in_raw: U256::from(1_000_000_000_000_000_000u128),
            gross_profit_weth: profit_a,
            simulated_profit_weth: Some(profit_a),
            raw_swap_gas_used: 90_000,
            pre_refund_inner_gas_used: Some(70_000),
            standalone_tx_gas_measured: true,
            pre_weth_balance: Some(U256::from(1_000_000_000_000_000u64)),
            pre_balance_slot: Some(weth_balance_slot(BOTVM_EXECUTOR)),
            execute_calldata_hex: cd_a_hex.clone(),
            conflict_resources: vec![format!("{MOCK_POOL_A:#x}")],
            prop_amm_legs: Vec::new(),
            flashloan_borrow: None,
            dependencies: deps_a.clone(),
        },
        // Conflicting cycle sharing Pool A (must be excluded from pack!)
        SettlementCandidateInput {
            cycle_index: 1,
            edge_ids: vec!["edge-a-conflict".into()],
            profit_token: WETH_ADDRESS,
            amount_in_raw: U256::from(1_000_000_000_000_000_000u128),
            gross_profit_weth: U256::from(40_000_000_000_000_000u128),
            simulated_profit_weth: Some(U256::from(40_000_000_000_000_000u128)),
            raw_swap_gas_used: 90_000,
            pre_refund_inner_gas_used: Some(70_000),
            standalone_tx_gas_measured: true,
            pre_weth_balance: Some(U256::from(1_000_000_000_000_000u64)),
            pre_balance_slot: Some(weth_balance_slot(BOTVM_EXECUTOR)),
            execute_calldata_hex: cd_a_hex,
            conflict_resources: vec![format!("{MOCK_POOL_A:#x}")],
            prop_amm_legs: Vec::new(),
            flashloan_borrow: None,
            dependencies: deps_a,
        },
        // Disjoint Cycle B on Pool B (must pack with Cycle A into 0x16 TRY_SUBSCRIPT!)
        SettlementCandidateInput {
            cycle_index: 2,
            edge_ids: vec!["edge-b".into()],
            profit_token: WETH_ADDRESS,
            amount_in_raw: U256::from(1_000_000_000_000_000_000u128),
            gross_profit_weth: profit_b,
            simulated_profit_weth: Some(profit_b),
            raw_swap_gas_used: 90_000,
            pre_refund_inner_gas_used: Some(70_000),
            standalone_tx_gas_measured: true,
            pre_weth_balance: Some(U256::from(1_000_000_000_000_000u64)),
            pre_balance_slot: Some(weth_balance_slot(BOTVM_EXECUTOR)),
            execute_calldata_hex: cd_b_hex,
            conflict_resources: vec![format!("{MOCK_POOL_B:#x}")],
            prop_amm_legs: Vec::new(),
            flashloan_borrow: None,
            dependencies: deps_b,
        },
    ];

    let packer = SettlementAndPacker::new(SettlementConfig {
        multi_cycle_packing_enabled: true,
        require_revm_verification_for_packed: true,
        verify_final_sweep_on_revm: true,
        ..SettlementConfig::default()
    });
    let ctx_ok = default_settlement_ctx(
        SYNTH_PARENT_HASH,
        default_synth_target_env(10_000_000_000), // 10 gwei
        10_000_000_000,
        Vec::new(),
        None,
        clock.now_unix_ms(),
    );

    let out = packer.settle_and_pack_wave(Some(revm.as_ref()), &ctx_ok, &candidates, &clock)?;
    assert!(out.packed_attempted && out.packed_revm_verified);
    let winner = out.winner.ok_or("expected packed winner")?;
    assert_eq!(winner.kind, WaveSettlementWinnerKind::PackedMultiCycle0x16);
    assert_eq!(winner.selected_cycle_indices, vec![0, 2]);
    assert_eq!(winner.sweep_mode, Some(WethSweepEncodingMode::V5Dynamic0x17));
    // Real BotVM v5 REVM whole-bundle verification proved exact 0.08 WETH (`0 wei` exact)!
    assert_eq!(
        winner.wave_candidate.gross_profit_wei,
        profit_a + profit_b,
        "packed 0x16 REVM verification must realize exact 0.08 WETH combined profit"
    );
    assert!(
        winner
            .final_sweep_verification
            .as_ref()
            .is_some_and(|v| v.ok),
        "0x17-wrapped 0x16 bundle must execute cleanly on real BotVM v5 bytecode"
    );
    assert!(winner.on_chain_floor_payout_wei.is_some());
    // R-07 / R-08 exact per-wave dependency union: ONLY maker-a + maker-b (NOT maker-unused!)
    assert_eq!(
        winner.wave_candidate.pinned_venue_versions,
        vec![("maker-a".to_string(), 1), ("maker-b".to_string(), 1)]
    );
    assert_eq!(
        winner.wave_candidate.shared_state_versions,
        vec![
            (format!("{MOCK_POOL_A:#x}"), 1),
            (format!("{MOCK_POOL_B:#x}"), 0),
        ]
    );

    // Gate 2 worst-case survival fallback test: at 250 gwei base fee, Primary Cycle A (0.05 WETH)
    // survives standalone (90k+25k = 115k * 250gwei = 0.02875 WETH < 0.05 WETH) BUT CANNOT survive
    // Secondary Cycle B's worst-case OOG burn in a packed 0x16 bundle -> MUST reject packed bundle
    // and fall back cleanly to SingleCycle 0!
    let ctx_high_bf = default_settlement_ctx(
        SYNTH_PARENT_HASH,
        default_synth_target_env(250_000_000_000), // 250 gwei
        250_000_000_000,
        Vec::new(),
        None,
        clock.now_unix_ms(),
    );
    let fallback_out =
        packer.settle_and_pack_wave(Some(revm.as_ref()), &ctx_high_bf, &candidates, &clock)?;
    assert!(fallback_out.packed_attempted);
    assert!(
        fallback_out.packed_rejected_reason.is_some(),
        "Gate 2 must reject unsafe packed bundle at high base fee"
    );
    let fb_winner = fallback_out.winner.ok_or("expected safe single fallback")?;
    assert_eq!(fb_winner.kind, WaveSettlementWinnerKind::SingleCycle);
    assert_eq!(fb_winner.selected_cycle_indices, vec![0]);
    assert_eq!(
        fb_winner.wave_candidate.pinned_venue_versions,
        vec![("maker-a".to_string(), 1)]
    );

    Ok(())
}

// ============================================================================
// Fact-Gate 4: `> 64 WETH` Whale Extrapolation + Conflict-Aware Fine Top-K
//              + All 6 Swap/BlockScan Modes + 25-Thread Single-Flight 6D Cache
// ============================================================================

#[test]
fn fact_gate_4_whale_extrapolation_conflict_fine_all_modes_and_single_flight() -> Result<(), String>
{
    let clock = VirtualClock::new(1_798_217_600_000);
    let whale_code = build_whale_concave_weth_pool_code(WETH_ADDRESS);
    let revm = seed_synthetic_revm_with_real_botvm_v5(&[(
        MOCK_POOL_WHALE,
        U256::ZERO,
        Some(whale_code),
        Vec::new(),
    )])?;

    // Build parametric BotVM template calling `MOCK_POOL_WHALE` with 32-byte `amount` calldata!
    let placeholder_amt = U256::from(0x1122_3344_5566_7788u128).to_be_bytes::<32>();
    let call_script = encode_call(&format!("{MOCK_POOL_WHALE:#x}"), &placeholder_amt)?;
    let template_bytes = build_execute_calldata_bytes(&call_script);
    let amt_off = template_bytes
        .windows(32)
        .position(|w| w == placeholder_amt)
        .ok_or("placeholder amount not found in template")? as u32;

    let cached_whale_tpl = CachedCycleTemplate {
        key: CycleTemplateKey {
            funding_source: "standing-balance".into(),
            funding_id: None,
            action_adapter_id: "direct".into(),
            execution_adapter: "botvm-v5".into(),
            route_key: "whale-edge".into(),
            leg_versions: vec!["whale-edge:v1".into()],
            block_identity: format!("{SYNTH_PARENT_HASH:#x}"),
            max_amount_in_dec: U256::from(2_048_000_000_000_000_000_000u128).to_string(),
            compiler_authority_epoch: 1,
        },
        template_bytes,
        profit_token: WETH_ADDRESS,
        flash_token: WETH_ADDRESS,
        tail_conversion_edge_id: None,
        rotated_edge_ids: vec!["whale-edge".into()],
        amount_offsets_16: Vec::new(),
        amount_offsets_32: vec![amt_off],
        min_return_offsets_32: Vec::new(),
        max_amount_in: U256::from(2_048_000_000_000_000_000_000u128), // 2048 WETH cap!
        max_flash_amount: U256::from(2_048_000_000_000_000_000_000u128),
        max_flash_amount_weth: Some(U256::from(2_048_000_000_000_000_000_000u128)),
        profit_to_weth_num: None,
        profit_to_weth_den: None,
        pre_balance_slot: Some(weth_balance_slot(BOTVM_EXECUTOR)),
        leg_version_pairs: vec![("whale-edge".into(), "v1".into())],
    };

    let engine = SizingEngine::new(
        SizingEngineConfig {
            enable_whale_extrapolation: true,
            ..SizingEngineConfig::default()
        },
        Arc::clone(&revm),
        None,
        SettlementAndPacker::new(SettlementConfig::default()),
    );

    // 1. Run `> 64 WETH` whale extrapolation across ALL 6 Swap/BlockScan `OpportunitySource` modes!
    for mode in [
        OpportunitySource::BlockScan,
        OpportunitySource::StateStream,
        OpportunitySource::PublicMempool,
        OpportunitySource::MevBlocker,
        OpportunitySource::Servo,
        OpportunitySource::MevShare,
    ] {
        let req = SizingRequest {
            source: mode,
            chain_id: 1,
            parent_hash: SYNTH_PARENT_HASH,
            compiler_authority_epoch: 1,
            target_env: default_synth_target_env(10_000_000_000),
            blob_base_fee: None,
            executor_address: BOTVM_EXECUTOR,
            owner_address: BOTVM_OWNER,
            base_r3a_overrides: Vec::new(),
            forbidden_r2_harness_addresses: vec![RECORDER_HARNESS],
            required_code_bundle_ids: Vec::new(),
            cycles: vec![SizingCycleInput {
                cycle_index: 7,
                source: SizingCycleSource::CachedTemplate(Box::new(cached_whale_tpl.clone())),
                conflict_resources: vec![format!("{MOCK_POOL_WHALE:#x}")],
                prop_amm_legs: Vec::new(),
                dependencies: WaveDependencyVersions::default(),
                pre_balance_slot: Some(weth_balance_slot(BOTVM_EXECUTOR)),
                gas_limit: Some(1_000_000),
                standalone_tx_gas_measured: true,
                custom_coarse_amounts: None,
                per_cycle_overrides: Vec::new(),
            }],
            deadline_ms: clock.now_unix_ms() + 10_000,
            cancel_flag: Arc::new(AtomicBool::new(false)),
        };
        let out = engine.size_cycles(&req, None, &clock)?;
        assert_eq!(out.source, mode);
        assert!(!out.cancelled && !out.stale_tip);
        assert_eq!(out.whale_cycles_run, 1);
        let rep = &out.cycles[0];
        assert!(rep.whale_triggered, "{mode:?}: whale extrapolation MUST trigger past 64 WETH");
        assert!(
            rep.optimal_amount_in_raw > U256::from(64_000_000_000_000_000_000u128),
            "{mode:?}: whale optimum must exceed 64 WETH, got {}",
            rep.optimal_amount_in_raw
        );
        // Exact analytical peak is 256 WETH -> 1.28 WETH profit (vs 0.56 WETH at 64 WETH)!
        assert_eq!(
            rep.optimal_amount_in_raw,
            U256::from(256_000_000_000_000_000_000u128),
            "{mode:?}: whale grid must locate exact 256 WETH optimum"
        );
        assert_eq!(
            rep.gross_profit_weth,
            U256::from(1_280_000_000_000_000_000u128),
            "{mode:?}: whale profit must be exact 1.28 WETH"
        );
        assert!(rep
            .trials
            .iter()
            .any(|t| t.phase == SizingTrialPhase::Whale));
    }

    // 2. Conflict-aware fine selection (`resolve_r3a_fine_top_k` + `collect_cycle_conflict_resources`):
    assert_eq!(resolve_r3a_fine_top_k(true, None), 28);
    assert_eq!(resolve_r3a_fine_top_k(false, None), 3);
    let mut topo_idx = EdgeTopologyIndex::new();
    for i in 0..10 {
        topo_idx.insert(EdgeTopologyRecord {
            edge_id: format!("e-shared-{i}"),
            instance_key: "pool:hot-shared".into(),
            token_in: WETH_ADDRESS,
            token_out: MOCK_CLAIM_TOKEN,
            resources: vec!["pool:hot-shared".into()],
            conflict_resources: vec!["pool:hot-shared".into()],
            conversion: true,
            depth_score: Some(1.0),
            leaves_standing_position: false,
        });
    }
    for (i, pool) in ["pool:disjoint-b", "pool:disjoint-c", "pool:disjoint-d"]
        .iter()
        .enumerate()
    {
        topo_idx.insert(EdgeTopologyRecord {
            edge_id: format!("e-disjoint-{i}"),
            instance_key: (*pool).into(),
            token_in: WETH_ADDRESS,
            token_out: MOCK_CLAIM_TOKEN,
            resources: vec![(*pool).into()],
            conflict_resources: vec![(*pool).into()],
            conversion: true,
            depth_score: Some(1.0),
            leaves_standing_position: false,
        });
    }
    let mut ranked = Vec::new();
    for i in 0..10 {
        let (p, e) = collect_cycle_conflict_resources(&[format!("e-shared-{i}")], &topo_idx);
        ranked.push(FineSelectionCandidate {
            index: i,
            conflict_resources: p.into_iter().chain(e).collect(),
            prop_amm_legs: Vec::new(),
        });
    }
    for i in 0..3 {
        let (p, e) = collect_cycle_conflict_resources(&[format!("e-disjoint-{i}")], &topo_idx);
        ranked.push(FineSelectionCandidate {
            index: 10 + i,
            conflict_resources: p.into_iter().chain(e).collect(),
            prop_amm_legs: Vec::new(),
        });
    }
    let (fine_k, picked) = select_conflict_aware_fine_candidates(&ranked, true, None);
    assert_eq!(fine_k, 28);
    // MUST pick Top 3 (0, 1, 2) PLUS all 3 conflict-disjoint partners (10, 11, 12) for 0x16 packing!
    assert_eq!(picked, vec![0, 1, 2, 10, 11, 12]);

    // 3. 25-thread Single-Flight `CycleTemplateCache` + 6D invalidation proof:
    let cache = Arc::new(CycleTemplateCache::new(128));
    let compile_calls = Arc::new(AtomicUsize::new(0));
    let barrier = Arc::new(Barrier::new(25));
    let mut key_v1 = cached_whale_tpl.key.clone();
    key_v1.route_key = "whale-edge-1>whale-edge-2".into();
    key_v1.leg_versions = vec!["whale-edge-1:v1".into(), "whale-edge-2:v1".into()];
    let entry_v1 = mev_botvm::CompiledCycleTemplateEntry {
        template_bytes_hex: format!("0x{}", hex::encode(&cached_whale_tpl.template_bytes)),
        profit_token: format!("{WETH_ADDRESS:#x}"),
        flash_token: format!("{WETH_ADDRESS:#x}"),
        tail_conversion_edge_id: None,
        rotated_edge_ids: vec!["whale-edge-1".into(), "whale-edge-2".into()],
        amount_offsets_16: Vec::new(),
        amount_offsets: vec![amt_off],
        min_return_offsets: Vec::new(),
        max_amount_in: cached_whale_tpl.max_amount_in.to_string(),
        max_flash_amount: cached_whale_tpl.max_flash_amount.to_string(),
        max_flash_amount_weth: Some(cached_whale_tpl.max_flash_amount.to_string()),
        profit_to_weth_num: None,
        profit_to_weth_den: None,
        funding_source: key_v1.funding_source.clone(),
        funding_id: key_v1.funding_id.clone(),
        action_adapter_id: key_v1.action_adapter_id.clone(),
        execution_adapter: key_v1.execution_adapter.clone(),
        leg_versions: key_v1.leg_versions.clone(),
        block_identity: key_v1.block_identity.clone(),
        compiler_authority_epoch: key_v1.compiler_authority_epoch,
        leaves_standing_position: false,
        dynamic_signed_or_unsupported: false,
        cacheable: Some(true),
        fallback_reason: None,
        pre_balance_slot: None,
    };

    let mut handles = Vec::new();
    for _ in 0..25 {
        let c = Arc::clone(&cache);
        let calls = Arc::clone(&compile_calls);
        let b = Arc::clone(&barrier);
        let k = key_v1.clone();
        let e = entry_v1.clone();
        handles.push(std::thread::spawn(move || {
            let local_clock = VirtualClock::new(1_798_217_600_000);
            b.wait();
            let res = c.get_or_compile_single_flight(k, &local_clock, Some(1_798_217_610_000), |_| {
                calls.fetch_add(1, Ordering::AcqRel);
                Ok(Some(e.clone()))
            });
            res.is_ok_and(|o| o.template.is_some())
        }));
    }
    for h in handles {
        assert!(h.join().map_err(|_| "single-flight thread panic")?);
    }
    assert_eq!(
        compile_calls.load(Ordering::Acquire),
        1,
        "25-thread Single-Flight MUST compile template exactly ONCE!"
    );
    // 6D invalidation: changing `compiler_authority_epoch` or `block_identity` misses old entry!
    let mut key_v2 = key_v1.clone();
    key_v2.compiler_authority_epoch = 2;
    assert!(cache.get(&key_v2).is_none());

    Ok(())
}

// ============================================================================
// Fact-Gate 5: R-12 Zero Harness Leak + R-21 `< 1 ms` `cancel_flag` Abort
// ============================================================================

#[test]
fn fact_gate_5_r12_zero_harness_leak_and_r21_sub_millisecond_cancel() -> Result<(), String> {
    let clock = VirtualClock::new(1_798_217_600_000);
    let owner_batch_code = build_batch_probe_owner_code(BOTVM_EXECUTOR)?;
    let recorder_code = build_batch_recorder_code(BOTVM_EXECUTOR, BOTVM_OWNER)?;

    // 1. R-12 strict separation of `base_r2_overrides` vs `base_r3a_overrides`
    let split = build_r3a_overrides_r12_clean(
        BOTVM_OWNER,
        BOTVM_EXECUTOR,
        &[BOTVM_OWNER, RECORDER_HARNESS],
        &[
            HotInternalAccountOverrideWire {
                address: format!("{BOTVM_OWNER:#x}"),
                balance: Some("50000000000000000000".into()),
                nonce: Some(10),
                code_hex: Some(format!("0x{}", hex::encode(&owner_batch_code))),
                code_bundle_id: None,
                state_clear: false,
                state_diff: Vec::new(),
                is_r2_probe_only: false,
            },
            HotInternalAccountOverrideWire {
                address: format!("{RECORDER_HARNESS:#x}"),
                balance: None,
                nonce: None,
                code_hex: Some(format!("0x{}", hex::encode(&recorder_code))),
                code_bundle_id: None,
                state_clear: false,
                state_diff: Vec::new(),
                is_r2_probe_only: false,
            },
        ],
        &[HotInternalAccountOverrideWire {
            address: format!("{BOTVM_OWNER:#x}"),
            balance: None,
            nonce: None,
            code_hex: None,
            code_bundle_id: Some("batch_probe_owner".into()),
            state_clear: false,
            state_diff: Vec::new(),
            is_r2_probe_only: true,
        }],
    )?;
    assert!(split
        .base_r2_overrides
        .iter()
        .any(|o| o.address == BOTVM_OWNER && (o.inline_code.is_some() || o.code_bundle_id.is_some())));
    assert!(split
        .base_r2_overrides
        .iter()
        .any(|o| o.address == RECORDER_HARNESS));
    // ZERO harness code on owner and ZERO recorder harness address in `base_r3a_overrides`!
    assert!(split.base_r3a_overrides.iter().all(|o| {
        !(o.address == BOTVM_OWNER && (o.inline_code.is_some() || o.code_bundle_id.is_some()))
            && o.address != RECORDER_HARNESS
    }));

    // Malicious external diff attempting to overwrite owner/executor/harness MUST be stripped!
    let mut bad_diff = CanonicalStateDiff::default();
    bad_diff.accounts.insert(
        BOTVM_OWNER,
        StateDiffAccountOverride {
            code: Some(vec![0x60, 0x00, 0x60, 0x00, 0xfd]),
            ..StateDiffAccountOverride::default()
        },
    );
    bad_diff.accounts.insert(
        RECORDER_HARNESS,
        StateDiffAccountOverride {
            code: Some(vec![0x60, 0x00]),
            ..StateDiffAccountOverride::default()
        },
    );
    let safe_merged = merge_r3a_overrides_with_state_diff_r12(
        &split.base_r3a_overrides,
        &bad_diff,
        BOTVM_OWNER,
        BOTVM_EXECUTOR,
        &[RECORDER_HARNESS],
    )?;
    assert_r3a_overrides_clean(&safe_merged, BOTVM_OWNER, &[RECORDER_HARNESS])?;

    // Accidentally passing `base_r2_overrides` into `SizingEngine` OR `SettlementAndPacker` MUST FAIL CLOSED!
    let revm = seed_synthetic_revm_with_real_botvm_v5(&[])?;
    let engine = SizingEngine::new(
        SizingEngineConfig::default(),
        Arc::clone(&revm),
        None,
        SettlementAndPacker::new(SettlementConfig::default()),
    );
    let leaked_req = SizingRequest {
        source: OpportunitySource::StateStream,
        chain_id: 1,
        parent_hash: SYNTH_PARENT_HASH,
        compiler_authority_epoch: 1,
        target_env: default_synth_target_env(10_000_000_000),
        blob_base_fee: None,
        executor_address: BOTVM_EXECUTOR,
        owner_address: BOTVM_OWNER,
        base_r3a_overrides: split.base_r2_overrides.clone(), // LEAK!
        forbidden_r2_harness_addresses: vec![RECORDER_HARNESS],
        required_code_bundle_ids: Vec::new(),
        cycles: Vec::new(),
        deadline_ms: clock.now_unix_ms() + 5_000,
        cancel_flag: Arc::new(AtomicBool::new(false)),
    };
    let leak_err = engine
        .size_cycles(&leaked_req, None, &clock)
        .err()
        .ok_or("SizingEngine MUST reject leaked base_r2_overrides (R-12)")?;
    assert!(
        leak_err.contains("r12_harness_leak"),
        "expected r12_harness_leak error, got {leak_err}"
    );

    let leaked_ctx = default_settlement_ctx(
        SYNTH_PARENT_HASH,
        default_synth_target_env(10_000_000_000),
        10_000_000_000,
        split.base_r2_overrides,
        None,
        clock.now_unix_ms(),
    );
    let settle_leak_err = engine
        .settlement_packer()
        .settle_and_pack_wave(Some(revm.as_ref()), &leaked_ctx, &[], &clock)
        .err()
        .ok_or("SettlementAndPacker MUST reject leaked base_r2_overrides (R-12)")?;
    assert!(settle_leak_err.contains("r12_harness_leak"));

    // 2. R-21 `< 1 ms` `cancel_flag` abort inside coarse/fine sizing loop!
    let cancel_flag = Arc::new(AtomicBool::new(true));
    let mut many_cycles = Vec::new();
    for i in 0..24u32 {
        many_cycles.push(SizingCycleInput {
            cycle_index: i,
            source: SizingCycleSource::ExplicitCalls {
                edge_ids: vec![format!("e-{i}")],
                profit_token: WETH_ADDRESS,
                profit_to_weth_num: None,
                profit_to_weth_den: None,
                trials: vec![(U256::from(10_000_000_000_000_000u64), Bytes::from_static(&[0x06, 0x1c, 0xf1, 0x94]))],
            },
            conflict_resources: vec![format!("pool:{i}")],
            prop_amm_legs: Vec::new(),
            dependencies: WaveDependencyVersions::default(),
            pre_balance_slot: None,
            gas_limit: Some(500_000),
            standalone_tx_gas_measured: true,
            custom_coarse_amounts: None,
            per_cycle_overrides: Vec::new(),
        });
    }
    let cancel_req = SizingRequest {
        source: OpportunitySource::StateStream,
        chain_id: 1,
        parent_hash: SYNTH_PARENT_HASH,
        compiler_authority_epoch: 1,
        target_env: default_synth_target_env(10_000_000_000),
        blob_base_fee: None,
        executor_address: BOTVM_EXECUTOR,
        owner_address: BOTVM_OWNER,
        base_r3a_overrides: safe_merged,
        forbidden_r2_harness_addresses: vec![RECORDER_HARNESS],
        required_code_bundle_ids: Vec::new(),
        cycles: many_cycles,
        deadline_ms: clock.now_unix_ms() + 10_000,
        cancel_flag,
    };
    let t0 = Instant::now();
    let cancel_out = engine.size_cycles(&cancel_req, None, &clock)?;
    let abort_elapsed = t0.elapsed();
    assert!(cancel_out.cancelled);
    assert_eq!(cancel_out.coarse_chunks_run, 0);
    assert_eq!(cancel_out.fine_chunks_run, 0);
    assert!(
        abort_elapsed.as_micros() < 1_000,
        "R-21 VIOLATION: cancel_flag abort took {:?} (must be < 1 ms)",
        abort_elapsed
    );

    // Also test mid-flight abort inside coarse chunk loop when deadline expires after chunk 0!
    struct TickAfterCallsClock {
        base_ms: u64,
        calls: AtomicUsize,
        expire_after: usize,
        jump_ms: u64,
    }
    impl RuntimeClock for TickAfterCallsClock {
        fn now_unix_ms(&self) -> u64 {
            let n = self.calls.fetch_add(1, Ordering::AcqRel);
            if n >= self.expire_after {
                self.base_ms + self.jump_ms
            } else {
                self.base_ms
            }
        }
    }
    let chunked_engine = SizingEngine::new(
        SizingEngineConfig {
            coarse_chunk_size: 1,
            ..SizingEngineConfig::default()
        },
        Arc::clone(&revm),
        None,
        SettlementAndPacker::new(SettlementConfig::default()),
    );
    let mid_flight_clock = TickAfterCallsClock {
        base_ms: 1_798_217_600_000,
        calls: AtomicUsize::new(0),
        // Allow initial pre-flight + cycle prep + chunk 0, then trip deadline before chunk 1!
        expire_after: 28,
        jump_ms: 20_000,
    };
    let mid_req = SizingRequest {
        cancel_flag: Arc::new(AtomicBool::new(false)),
        deadline_ms: 1_798_217_610_000,
        ..cancel_req
    };
    let mid_out = chunked_engine.size_cycles(&mid_req, None, &mid_flight_clock)?;
    assert!(mid_out.cancelled, "mid-flight chunk loop MUST abort cleanly");
    assert!(
        mid_out.coarse_chunks_run >= 1 && mid_out.coarse_chunks_run < 24,
        "mid-flight abort must stop early after chunk {}, not run all 24 chunks",
        mid_out.coarse_chunks_run
    );

    // Also test settlement cancel abort < 1 ms
    let settle_cancel_flag = Arc::new(AtomicBool::new(true));
    let cancel_settle_ctx = default_settlement_ctx(
        SYNTH_PARENT_HASH,
        default_synth_target_env(10_000_000_000),
        10_000_000_000,
        Vec::new(),
        Some(settle_cancel_flag),
        clock.now_unix_ms(),
    );
    let t1 = Instant::now();
    let s_out = engine
        .settlement_packer()
        .settle_and_pack_wave(Some(revm.as_ref()), &cancel_settle_ctx, &[], &clock)?;
    assert!(s_out.cancelled);
    assert!(t1.elapsed().as_micros() < 1_000);

    Ok(())
}

// ============================================================================
// Fact-Gate 6: Claim Sizing Unity (`BlockSnapshot` + `P0-19` Native ETH Proof
//              + Shared `compile_plan` + Real BotVM v5 REVM + `SettlementAndPacker`)
// ============================================================================

#[test]
fn fact_gate_6_claim_sizing_unity_block_snapshot_p0_19_compile_plan_and_settle(
) -> Result<(), String> {
    let clock = VirtualClock::new(1_798_217_600_000);
    let registry = AdapterRegistry::production_default();

    let claim_surplus = U256::from(1_000_000_000_000_000_000u128); // 1.0 CLAIM_TOKEN
    let exit_weth_out = U256::from(80_000_000_000_000_000u128); // 0.08 WETH

    // Seed real BotVM v5 + real WETH + MockErc20 (CLAIM_TOKEN) + MockClaimTarget + MockClaimExitPool
    let erc20_code = build_minimal_erc20_code();
    let claim_target_code = build_erc20_payout_pool_code(MOCK_CLAIM_TOKEN, claim_surplus);
    let exit_pool_code = build_erc20_payout_pool_code(WETH_ADDRESS, exit_weth_out);
    let claim_target_slot = U256::from_be_slice(MOCK_CLAIM_TARGET.as_slice());

    let revm = seed_synthetic_revm_with_real_botvm_v5(&[
        (
            MOCK_CLAIM_TOKEN,
            U256::ZERO,
            Some(erc20_code),
            vec![(claim_target_slot, claim_surplus * U256::from(10u64))],
        ),
        (MOCK_CLAIM_TARGET, U256::ZERO, Some(claim_target_code), Vec::new()),
        (MOCK_CLAIM_EXIT_POOL, U256::ZERO, Some(exit_pool_code), Vec::new()),
    ])?;

    // Build shared canonical `BlockSnapshot` containing 1-hop `MOCK_CLAIM_TOKEN -> WETH` exit edge!
    let topo = StaticTopology::build(
        1,
        "claim-unity-fp",
        SYNTH_PARENT_HASH,
        vec![StaticEdgeRecord {
            edge_id: "exit-claim-to-weth".into(),
            pool_address: MOCK_CLAIM_EXIT_POOL,
            instance_key: format!("{MOCK_CLAIM_EXIT_POOL:#x}"),
            token_in: MOCK_CLAIM_TOKEN,
            token_out: WETH_ADDRESS,
            state_resource_key: format!("{MOCK_CLAIM_EXIT_POOL:#x}"),
            conflict_resources: vec![format!("{MOCK_CLAIM_EXIT_POOL:#x}")],
            is_standby: false,
            is_protocol: false,
            conversion: true,
            leaves_standing_position: false,
            slot_kind: "swap".into(),
            protocol_action: None,
            edge_kind: "swap".into(),
        }],
    );
    let mut overlay = QuoteOverlay {
        block_number: 26_708_683,
        block_hash: SYNTH_PARENT_HASH,
        ..QuoteOverlay::default()
    };
    overlay.quotes.insert(
        "exit-claim-to-weth".into(),
        EdgeQuoteEntry {
            amount_in_raw: claim_surplus,
            amount_out_raw: exit_weth_out,
        },
    );
    overlay
        .token_to_weth_ratios
        .insert(WETH_ADDRESS, TokenMarkRate::one());
    let snapshot = BlockSnapshot {
        execution_epoch: 1,
        graph_generation: 1,
        block_number: 26_708_683,
        block_hash: SYNTH_PARENT_HASH,
        parent_hash: B256::ZERO,
        timestamp_sec: 1_798_217_588,
        base_fee_per_gas_wei: 10_000_000_000,
        next_base_fee_wei: 10_000_000_000,
        gas_limit: 36_000_000,
        gas_used: 18_000_000,
        static_topology: topo,
        quote_overlay: Arc::new(overlay),
    };

    // Build real BotVM runtime amount programs enforcing exact on-chain Claim & Exit balance conservation!
    // 1) claim_program: reg[1] = CLAIM_TOKEN.balanceOf(executor); call MOCK_CLAIM_TARGET;
    //                   reg[2] = CLAIM_TOKEN.balanceOf(executor); reg[0] = reg[2] - reg[1] (claimed delta!)
    let mut bal_exec_cd = vec![0x70, 0xa0, 0x82, 0x31];
    bal_exec_cd.extend_from_slice(&[0u8; 12]);
    bal_exec_cd.extend_from_slice(BOTVM_EXECUTOR.as_slice());
    let static_spec = RuntimeCallSpec {
        is_static: true,
        ..RuntimeCallSpec::default()
    };
    let mut claim_prog_builder = BotVmRuntimeAmountProgram::new();
    claim_prog_builder
        .call(&format!("{MOCK_CLAIM_TOKEN:#x}"), &bal_exec_cd, &static_spec)?
        .load(1, 0)?
        .direct_call(&format!("{MOCK_CLAIM_TARGET:#x}"), &[0xaa])?
        .call(&format!("{MOCK_CLAIM_TOKEN:#x}"), &bal_exec_cd, &static_spec)?
        .load(2, 0)?
        .math(MathOp::Sub, 0, 2, 1)?;
    let claim_prog_hex = format!("0x{}", hex::encode(claim_prog_builder.bytes()?));

    // 2) exit_leg program: transfer(MOCK_CLAIM_EXIT_POOL, reg[0]) on CLAIM_TOKEN -> call MOCK_CLAIM_EXIT_POOL (pays 0.08 WETH!)
    let mut xfer_claim_cd = vec![0xa9, 0x05, 0x9c, 0xbb];
    xfer_claim_cd.extend_from_slice(&[0u8; 12]);
    xfer_claim_cd.extend_from_slice(MOCK_CLAIM_EXIT_POOL.as_slice());
    xfer_claim_cd.extend_from_slice(&[0u8; 32]);
    let mut exit_prog_builder = BotVmRuntimeAmountProgram::new();
    exit_prog_builder
        .call(
            &format!("{MOCK_CLAIM_TOKEN:#x}"),
            &xfer_claim_cd,
            &RuntimeCallSpec {
                patches: vec![CallPatchSpec { offset: 36, reg: 0 }],
                ..RuntimeCallSpec::default()
            },
        )?
        .direct_call(&format!("{MOCK_CLAIM_EXIT_POOL:#x}"), &[0xbb])?;
    let exit_prog_hex = format!("0x{}", hex::encode(exit_prog_builder.bytes()?));

    let source = CanonicalSource {
        number: 26_708_683,
        generation: 1,
        hash: format!("{SYNTH_PARENT_HASH:#x}"),
    };
    let executor_hex = format!("{BOTVM_EXECUTOR:#x}");
    let packer = SettlementAndPacker::new(SettlementConfig {
        multi_cycle_packing_enabled: false,
        verify_final_sweep_on_revm: true,
        ..SettlementConfig::default()
    });
    let settlement_ctx = default_settlement_ctx(
        SYNTH_PARENT_HASH,
        default_synth_target_env(10_000_000_000),
        10_000_000_000,
        Vec::new(),
        None,
        clock.now_unix_ms(),
    );

    let mk_base_input = |proof: ClaimProofVerificationInput| ClaimOpportunityInput {
        claim_id: "claim-0xdead".into(),
        claim_action_adapter_id: "selector-native-claim".into(),
        claim_target: format!("{MOCK_CLAIM_TARGET:#x}"),
        claim_program_hex: claim_prog_hex.clone(),
        claim_token: MOCK_CLAIM_TOKEN,
        surplus_amount: claim_surplus,
        settlement_tokens: BTreeSet::from([WETH_ADDRESS_HEX.to_string()]),
        extra_disabled_edge_ids: None,
        max_exit_candidates: 4,
        quote_tolerance_raw_units: U256::ZERO,
        configured_bribe_mode: BotVmBribeMode::CoinbaseTransfer,
        prefer_raw_entry: true,
        proof,
        compiled_exit_legs_by_edge_id: BTreeMap::from([(
            "exit-claim-to-weth".into(),
            ClaimCompiledExitLeg {
                token_in: format!("{MOCK_CLAIM_TOKEN:#x}"),
                token_out: format!("{WETH_ADDRESS:#x}"),
                program: exit_prog_hex.clone(),
                input_mode: None,
            },
        )]),
        claim_conflict_resources: vec![format!("{MOCK_CLAIM_TARGET:#x}")],
        dependencies: WaveDependencyVersions {
            pinned_venue_versions: BTreeMap::from([("claim-venue".into(), 3)]),
            shared_state_versions: BTreeMap::from([(format!("{MOCK_CLAIM_TARGET:#x}"), 0)]),
        },
        pre_balance_slot_by_token: BTreeMap::from([(
            WETH_ADDRESS,
            weth_balance_slot(BOTVM_EXECUTOR),
        )]),
        simulation_gas_limit: 2_000_000,
    };

    // 1. P0-19 Native ETH NEGATIVE GATE: `token_out == 0x00..00` with `native_deltas == None` MUST FAIL CLOSED!
    let native_zero = "0x0000000000000000000000000000000000000000";
    let provenance = TrustedTransportProvenance {
        kind: "local-revm".into(),
        fingerprint: "stage5-claim-test".into(),
    };
    let native_req_missing = AdapterRequest {
        id: "claim-p0-19-neg".into(),
        required: Some(true),
        body: AdapterRequestBody::Simulation(Box::new(SimulationRequest {
            is_effect_delta: true,
            execution_asset_boundary: None,
            pre_calls: None,
            call: SimulationCall {
                caller: CallerRef::Executor,
                execution_mode: Some(SimulationExecutionMode::ExecutorProgram),
                to: format!("{MOCK_CLAIM_TARGET:#x}"),
                data: "0xaa".into(),
            },
            observe_token_balances: None,
            observe_total_supplies: None,
            override_intent: FundedCallerOverrideIntent {
                caller: CallerRef::Executor,
                native_balance_wei: None,
                token_balances: None,
            },
            observe: vec![EffectObservationKind::NativeDelta],
        })),
    };
    let native_res_missing = AdapterRequestResult::Ok {
        id: "claim-p0-19-neg".into(),
        source: source.clone(),
        provenance: provenance.clone(),
        completion: RequestResultCompletion::Returned,
        data: "0x".into(),
        effects: Some(ObservedEffects {
            token_deltas: Some(Vec::new()),
            native_deltas: None, // MISSING NATIVE ETH PROOF!
            ..ObservedEffects::default()
        }),
    };
    let neg_out = evaluate_claim_opportunity(
        &mk_base_input(ClaimProofVerificationInput {
            request: native_req_missing,
            result: native_res_missing,
            source: source.clone(),
            token_out: native_zero.into(),
            other_tokens: Vec::new(),
            natural_surplus: claim_surplus,
            quoted_surplus: claim_surplus,
            rounding_raw_units: U256::ZERO,
            allow_sibling_positive_inflow: false,
        }),
        &snapshot,
        &registry,
        revm.as_ref(),
        &packer,
        &settlement_ctx,
        &clock,
    )?;
    assert!(
        !neg_out.proof_verified && neg_out.settlement.is_none(),
        "P0-19 VIOLATION: native ETH claim passed without native_deltas proof!"
    );

    // 1b. P0-19 Native ETH NEGATIVE GATE (mismatched native delta) MUST FAIL CLOSED!
    let native_res_mismatch = AdapterRequestResult::Ok {
        id: "claim-p0-19-neg".into(),
        source: source.clone(),
        provenance: provenance.clone(),
        completion: RequestResultCompletion::Returned,
        data: "0x".into(),
        effects: Some(ObservedEffects {
            token_deltas: Some(Vec::new()),
            native_deltas: Some(vec![NativeDelta {
                account: executor_hex.clone(),
                delta: u256_to_bigint(claim_surplus - U256::from(1u64)), // off by 1 wei!
            }]),
            ..ObservedEffects::default()
        }),
    };
    let native_req_mismatch = AdapterRequest {
        id: "claim-p0-19-neg".into(),
        required: Some(true),
        body: AdapterRequestBody::Simulation(Box::new(SimulationRequest {
            is_effect_delta: true,
            execution_asset_boundary: None,
            pre_calls: None,
            call: SimulationCall {
                caller: CallerRef::Executor,
                execution_mode: Some(SimulationExecutionMode::ExecutorProgram),
                to: format!("{MOCK_CLAIM_TARGET:#x}"),
                data: "0xaa".into(),
            },
            observe_token_balances: None,
            observe_total_supplies: None,
            override_intent: FundedCallerOverrideIntent {
                caller: CallerRef::Executor,
                native_balance_wei: None,
                token_balances: None,
            },
            observe: vec![EffectObservationKind::NativeDelta],
        })),
    };
    let mismatch_out = evaluate_claim_opportunity(
        &mk_base_input(ClaimProofVerificationInput {
            request: native_req_mismatch,
            result: native_res_mismatch,
            source: source.clone(),
            token_out: native_zero.into(),
            other_tokens: Vec::new(),
            natural_surplus: claim_surplus,
            quoted_surplus: claim_surplus,
            rounding_raw_units: U256::ZERO,
            allow_sibling_positive_inflow: false,
        }),
        &snapshot,
        &registry,
        revm.as_ref(),
        &packer,
        &settlement_ctx,
        &clock,
    )?;
    assert!(
        !mismatch_out.proof_verified && mismatch_out.settlement.is_none(),
        "P0-19 VIOLATION: native ETH claim passed with mismatched native delta!"
    );

    // 1c. P0-19 Native ETH POSITIVE GATE (exact matching native_deltas passes proof + conservation!)
    let native_req_exact = AdapterRequest {
        id: "claim-p0-19-native-ok".into(),
        required: Some(true),
        body: AdapterRequestBody::Simulation(Box::new(SimulationRequest {
            is_effect_delta: true,
            execution_asset_boundary: None,
            pre_calls: None,
            call: SimulationCall {
                caller: CallerRef::Executor,
                execution_mode: Some(SimulationExecutionMode::ExecutorProgram),
                to: format!("{MOCK_CLAIM_TARGET:#x}"),
                data: "0xaa".into(),
            },
            observe_token_balances: None,
            observe_total_supplies: None,
            override_intent: FundedCallerOverrideIntent {
                caller: CallerRef::Executor,
                native_balance_wei: None,
                token_balances: None,
            },
            observe: vec![EffectObservationKind::NativeDelta],
        })),
    };
    let native_res_exact = AdapterRequestResult::Ok {
        id: "claim-p0-19-native-ok".into(),
        source: source.clone(),
        provenance: provenance.clone(),
        completion: RequestResultCompletion::Returned,
        data: "0x".into(),
        effects: Some(ObservedEffects {
            token_deltas: Some(Vec::new()),
            native_deltas: Some(vec![NativeDelta {
                account: executor_hex.clone(),
                delta: u256_to_bigint(claim_surplus),
            }]),
            ..ObservedEffects::default()
        }),
    };
    let native_pos_out = evaluate_claim_opportunity(
        &mk_base_input(ClaimProofVerificationInput {
            request: native_req_exact,
            result: native_res_exact,
            source: source.clone(),
            token_out: native_zero.into(),
            other_tokens: Vec::new(),
            natural_surplus: claim_surplus,
            quoted_surplus: claim_surplus,
            rounding_raw_units: U256::ZERO,
            allow_sibling_positive_inflow: false,
        }),
        &snapshot,
        &registry,
        revm.as_ref(),
        &packer,
        &settlement_ctx,
        &clock,
    )?;
    assert!(
        native_pos_out.proof_verified && native_pos_out.conservation_verified,
        "P0-19 valid native ETH proof must pass proof & conservation gates: {:?}",
        native_pos_out.rejection_reason
    );

    // 2. Full E2E ERC-20 Claim Sizing through shared `BlockSnapshot`,
    //    shared `compile_plan`, real BotVM v5 REVM simulation, and shared `SettlementAndPacker`!
    let native_req_ok = AdapterRequest {
        id: "claim-p0-19-pos".into(),
        required: Some(true),
        body: AdapterRequestBody::Simulation(Box::new(SimulationRequest {
            is_effect_delta: true,
            execution_asset_boundary: None,
            pre_calls: None,
            call: SimulationCall {
                caller: CallerRef::Executor,
                execution_mode: Some(SimulationExecutionMode::ExecutorProgram),
                to: format!("{MOCK_CLAIM_TARGET:#x}"),
                data: "0xaa".into(),
            },
            observe_token_balances: None,
            observe_total_supplies: None,
            override_intent: FundedCallerOverrideIntent {
                caller: CallerRef::Executor,
                native_balance_wei: None,
                token_balances: None,
            },
            observe: vec![
                EffectObservationKind::TokenDelta,
                EffectObservationKind::NativeDelta,
            ],
        })),
    };
    let native_res_ok = AdapterRequestResult::Ok {
        id: "claim-p0-19-pos".into(),
        source: source.clone(),
        provenance,
        completion: RequestResultCompletion::Returned,
        data: "0x".into(),
        effects: Some(ObservedEffects {
            token_deltas: Some(vec![TokenDelta {
                token: format!("{MOCK_CLAIM_TOKEN:#x}"),
                account: executor_hex.clone(),
                delta: u256_to_bigint(claim_surplus),
            }]),
            native_deltas: Some(vec![NativeDelta {
                account: executor_hex,
                delta: BigInt::from(0u8),
            }]),
            ..ObservedEffects::default()
        }),
    };

    let e2e_out = evaluate_claim_opportunity(
        &mk_base_input(ClaimProofVerificationInput {
            request: native_req_ok,
            result: native_res_ok,
            source,
            token_out: format!("{MOCK_CLAIM_TOKEN:#x}"),
            other_tokens: Vec::new(),
            natural_surplus: claim_surplus,
            quoted_surplus: claim_surplus,
            rounding_raw_units: U256::ZERO,
            allow_sibling_positive_inflow: false,
        }),
        &snapshot,
        &registry,
        revm.as_ref(),
        &packer,
        &settlement_ctx,
        &clock,
    )?;
    assert!(e2e_out.proof_verified, "claim proof failed: {:?}", e2e_out.rejection_reason);
    assert!(e2e_out.conservation_verified);
    assert!(!e2e_out.cancelled);
    assert_eq!(e2e_out.exit_edges_scanned, 1);
    assert_eq!(e2e_out.evaluated_candidates.len(), 1);
    assert!(
        e2e_out.evaluated_candidates[0].sim_ok,
        "Claim BotVM v5 simulation failed: {:?}",
        e2e_out.evaluated_candidates[0].sim_error
    );
    assert_eq!(e2e_out.evaluated_candidates[0].sim_gross_profit_weth, exit_weth_out);

    let claim_settle = e2e_out.settlement.ok_or("expected Claim settlement outcome")?;
    let claim_winner = claim_settle
        .winner
        .ok_or_else(|| format!("expected Claim winner: {:?}", claim_settle.rejected_reason))?;
    assert_eq!(
        claim_winner.sweep_mode,
        Some(WethSweepEncodingMode::V5Dynamic0x17)
    );
    assert_eq!(claim_winner.wave_candidate.gross_profit_wei, exit_weth_out);
    assert!(claim_winner.wave_candidate.coinbase_bid_wei > U256::ZERO);
    assert!(claim_winner.wave_candidate.net_profit_wei >= U256::from(1_000_000_000_000u64));
    assert!(claim_winner
        .final_sweep_verification
        .as_ref()
        .is_some_and(|v| v.ok));
    assert_eq!(
        claim_winner.wave_candidate.edge_ids,
        vec!["claim:claim-0xdead".to_string(), "exit-claim-to-weth".to_string()]
    );
    assert_eq!(
        claim_winner.wave_candidate.pinned_venue_versions,
        vec![("claim-venue".to_string(), 3)]
    );

    Ok(())
}

// ============================================================================
// Fact-Gate 8 (U2): `0x16` Multi-Cycle Packing Upgrade — Real BotVM v5 REVM E2E
// ============================================================================

#[test]
fn fact_gate_8_u2_0x16_multi_cycle_packing_upgrade_real_revm_all_guards() -> Result<(), String> {
    assert_eq!(MAX_SHARED_PROP_AMM_PACK, 3);
    let clock = VirtualClock::new(1_798_217_700_000);

    // 4 disjoint public pools + 1 shared PropAMM pool + Curve metapool/3pool + shared read-only oracle
    let mock_pub_1: Address = address!("1111111111111111111111111111111111110101");
    let mock_pub_2: Address = address!("1111111111111111111111111111111111110102");
    let mock_pub_3: Address = address!("1111111111111111111111111111111111110103");
    let mock_pub_4: Address = address!("1111111111111111111111111111111111110104");
    let mock_prop_p: Address = address!("2222222222222222222222222222222222220201");
    let usdc_addr: Address = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");

    let p1 = U256::from(45_000_000_000_000_000u128); // 0.045 WETH
    let p2 = U256::from(35_000_000_000_000_000u128); // 0.035 WETH
    let p3 = U256::from(25_000_000_000_000_000u128); // 0.025 WETH
    let p4 = U256::from(20_000_000_000_000_000u128); // 0.020 WETH

    let revm = seed_synthetic_revm_with_real_botvm_v5(&[
        (mock_pub_1, U256::ZERO, Some(build_erc20_payout_pool_code(WETH_ADDRESS, p1)), Vec::new()),
        (mock_pub_2, U256::ZERO, Some(build_erc20_payout_pool_code(WETH_ADDRESS, p2)), Vec::new()),
        (mock_pub_3, U256::ZERO, Some(build_erc20_payout_pool_code(WETH_ADDRESS, p3)), Vec::new()),
        (mock_pub_4, U256::ZERO, Some(build_erc20_payout_pool_code(WETH_ADDRESS, p4)), Vec::new()),
    ])?;

    let mk_cd = |pool: Address, tag: u8| -> Result<String, String> {
        let call = encode_call(&format!("{pool:#x}"), &[tag])?;
        let guard = encode_profit_delta_guard_v4(WETH_ADDRESS_HEX, &BigInt::from(1u8), &call)?;
        Ok(format!(
            "0x{}",
            hex::encode(build_raw_execute_calldata_bytes(&guard)?)
        ))
    };
    let cd1 = mk_cd(mock_pub_1, 1)?;
    let cd2 = mk_cd(mock_pub_2, 2)?;
    let cd3 = mk_cd(mock_pub_3, 3)?;
    let cd4 = mk_cd(mock_pub_4, 4)?;

    // Build topology index where ALL edges share read-only oracle in `edgeRec.resources`!
    let mut topo = EdgeTopologyIndex::new();
    for (eid, inst) in [
        ("pub-1", format!("{mock_pub_1:#x}")),
        ("pub-2", format!("{mock_pub_2:#x}")),
        ("pub-3", format!("{mock_pub_3:#x}")),
        ("pub-4", format!("{mock_pub_4:#x}")),
    ] {
        topo.insert(EdgeTopologyRecord {
            edge_id: eid.into(),
            instance_key: inst.clone(),
            token_in: WETH_ADDRESS,
            token_out: usdc_addr,
            resources: vec![inst.clone(), "execution-resource:readonly-datafeed".into()],
            conflict_resources: vec![inst],
            depth_score: None,
            leaves_standing_position: false,
            conversion: true,
        });
    }
    // Curve metapool sharing Curve `extraResourcePools` (`curve:3pool`)
    topo.insert(EdgeTopologyRecord {
        edge_id: "curve-meta".into(),
        instance_key: "curve:metapool".into(),
        token_in: WETH_ADDRESS,
        token_out: usdc_addr,
        resources: vec![
            "curve:metapool".into(),
            "execution-resource:readonly-datafeed".into(),
        ],
        conflict_resources: vec!["curve:metapool".into(), "curve:3pool".into()],
        depth_score: None,
        leaves_standing_position: false,
        conversion: true,
    });
    topo.insert(EdgeTopologyRecord {
        edge_id: "curve-base".into(),
        instance_key: "curve:3pool".into(),
        token_in: usdc_addr,
        token_out: WETH_ADDRESS,
        resources: vec!["curve:3pool".into()],
        conflict_resources: vec!["curve:3pool".into()],
        depth_score: None,
        leaves_standing_position: false,
        conversion: true,
    });
    // PropAMM P forward (`USDC -> WETH`) and reverse (`WETH -> USDC`)
    let prop_key = format!("{mock_prop_p:#x}");
    topo.insert(EdgeTopologyRecord {
        edge_id: "prop-p-fwd".into(),
        instance_key: prop_key.clone(),
        token_in: usdc_addr,
        token_out: WETH_ADDRESS,
        resources: vec![
            prop_key.clone(),
            "execution-resource:readonly-datafeed".into(),
        ],
        conflict_resources: vec![prop_key.clone(), "vault:prop-p".into()],
        depth_score: None,
        leaves_standing_position: false,
        conversion: true,
    });
    topo.insert(EdgeTopologyRecord {
        edge_id: "prop-p-rev".into(),
        instance_key: prop_key.clone(),
        token_in: WETH_ADDRESS,
        token_out: usdc_addr,
        resources: vec![prop_key.clone()],
        conflict_resources: vec![prop_key, "vault:prop-p".into()],
        depth_score: None,
        leaves_standing_position: false,
        conversion: true,
    });

    let prop_ids: std::collections::HashSet<String> =
        std::collections::HashSet::from(["prop-p-fwd".into(), "prop-p-rev".into()]);

    // Verify Case 1: read-only `resources` dropped, Curve `extraResourcePools` preserved!
    let r_pub1 = collect_cycle_pack_resources(&["pub-1".into(), "prop-p-fwd".into()], &topo, &prop_ids);
    let r_pub2 = collect_cycle_pack_resources(&["pub-2".into(), "prop-p-fwd".into()], &topo, &prop_ids);
    let r_pub3 = collect_cycle_pack_resources(&["pub-3".into(), "prop-p-fwd".into()], &topo, &prop_ids);
    let r_pub4 = collect_cycle_pack_resources(&["pub-4".into(), "prop-p-fwd".into()], &topo, &prop_ids);
    let r_opp = collect_cycle_pack_resources(&["pub-2".into(), "prop-p-rev".into()], &topo, &prop_ids);
    let r_curve_m = collect_cycle_pack_resources(&["curve-meta".into()], &topo, &prop_ids);
    let r_curve_b = collect_cycle_pack_resources(&["curve-base".into()], &topo, &prop_ids);

    assert!(
        !r_pub1
            .all_public_conflict_resources()
            .iter()
            .any(|k| k.contains("readonly-datafeed")),
        "read-only edgeRec.resources must NOT appear in write-conflict resources"
    );
    assert!(
        r_curve_m
            .all_public_conflict_resources()
            .contains(&"curve:3pool".to_string()),
        "Curve extraResourcePools MUST remain preserved"
    );
    assert_eq!(r_pub1.prop_amm_legs.len(), 1);

    let deps_of = |venue: &str, vver: u64, shared: Address, sver: u64| WaveDependencyVersions {
        pinned_venue_versions: BTreeMap::from([(venue.to_string(), vver)]),
        shared_state_versions: BTreeMap::from([(format!("{shared:#x}"), sver)]),
    };
    let one_eth = U256::from(1_000_000_000_000_000_000u128);
    let mk_settle_cand = |idx: u32,
                          edges: Vec<&str>,
                          pack_res: &mev_graph_enum::econ_rules::CyclePackResources,
                          gross: U256,
                          cd_hex: String,
                          deps: WaveDependencyVersions,
                          fl: Option<FlashloanBorrowUsage>| SettlementCandidateInput {
        cycle_index: idx,
        edge_ids: edges.into_iter().map(str::to_string).collect(),
        profit_token: WETH_ADDRESS,
        amount_in_raw: one_eth,
        gross_profit_weth: gross,
        simulated_profit_weth: Some(gross),
        raw_swap_gas_used: 90_000,
        pre_refund_inner_gas_used: Some(70_000),
        standalone_tx_gas_measured: true,
        pre_weth_balance: Some(U256::from(1_000_000_000_000_000u64)),
        pre_balance_slot: Some(weth_balance_slot(BOTVM_EXECUTOR)),
        execute_calldata_hex: cd_hex,
        conflict_resources: pack_res.all_public_conflict_resources(),
        prop_amm_legs: pack_res.prop_amm_legs.clone(),
        flashloan_borrow: fl,
        dependencies: deps,
    };

    let packer = SettlementAndPacker::new(SettlementConfig {
        multi_cycle_packing_enabled: true,
        require_revm_verification_for_packed: true,
        verify_final_sweep_on_revm: true,
        ..SettlementConfig::default()
    });
    let ctx_10g = default_settlement_ctx(
        SYNTH_PARENT_HASH,
        default_synth_target_env(10_000_000_000),
        10_000_000_000,
        Vec::new(),
        None,
        clock.now_unix_ms(),
    );

    // Case 2 + 3 + 4 + 5 + 8: Real BotVM v5 REVM 3-cycle same-direction shared PropAMM packing!
    // Candidates include:
    // - cyc 0: pub-1 + prop-p-fwd (0.045 WETH) [PRIMARY]
    // - cyc 1: pub-1 + prop-p-fwd (0.044 WETH) -> SHARED PUBLIC POOL -> REJECTED!
    // - cyc 2: pub-2 + prop-p-rev (0.043 WETH) -> OPPOSITE PROP-AMM DIR -> REJECTED!
    // - cyc 3: pub-2 + prop-p-fwd (0.035 WETH) -> 2nd SAME-DIR PROP-AMM -> ACCEPTED!
    // - cyc 4: pub-3 + prop-p-fwd (0.025 WETH) -> 3rd SAME-DIR PROP-AMM -> ACCEPTED!
    // - cyc 5: pub-4 + prop-p-fwd (0.020 WETH) -> 4th SAME-DIR PROP-AMM (> 3) -> REJECTED!
    let cands_3cycle = vec![
        mk_settle_cand(0, vec!["pub-1", "prop-p-fwd"], &r_pub1, p1, cd1.clone(), deps_of("maker-p", 5, mock_pub_1, 1), None),
        mk_settle_cand(1, vec!["pub-1", "prop-p-fwd"], &r_pub1, U256::from(44_000_000_000_000_000u128), cd1.clone(), deps_of("maker-bad-pub", 9, mock_pub_1, 1), None),
        mk_settle_cand(2, vec!["pub-2", "prop-p-rev"], &r_opp, U256::from(43_000_000_000_000_000u128), cd2.clone(), deps_of("maker-bad-opp", 9, mock_pub_2, 2), None),
        mk_settle_cand(3, vec!["pub-2", "prop-p-fwd"], &r_pub2, p2, cd2.clone(), deps_of("maker-p", 5, mock_pub_2, 2), None),
        mk_settle_cand(4, vec!["pub-3", "prop-p-fwd"], &r_pub3, p3, cd3.clone(), deps_of("maker-p", 5, mock_pub_3, 0), None),
        mk_settle_cand(5, vec!["pub-4", "prop-p-fwd"], &r_pub4, p4, cd4.clone(), deps_of("maker-bad-4th", 9, mock_pub_4, 4), None),
    ];

    let out_3 = packer.settle_and_pack_wave(Some(revm.as_ref()), &ctx_10g, &cands_3cycle, &clock)?;
    assert!(out_3.packed_attempted && out_3.packed_revm_verified);
    let win_3 = out_3.winner.ok_or("expected 3-cycle packed winner")?;
    assert_eq!(win_3.kind, WaveSettlementWinnerKind::PackedMultiCycle0x16);
    assert_eq!(
        win_3.selected_cycle_indices,
        vec![0, 3, 4],
        "must pack exact 3 same-direction PropAMM cycles and reject shared-public, opposite-dir, and 4th cycle!"
    );
    assert_eq!(win_3.packed_cycle_count, 3);
    assert_eq!(win_3.sweep_mode, Some(WethSweepEncodingMode::V5Dynamic0x17));
    assert_eq!(
        win_3.wave_candidate.gross_profit_wei,
        p1 + p2 + p3,
        "real BotVM v5 REVM 0x16 must realize exact 0.105 WETH across 3 packed cycles"
    );
    assert!(win_3.final_sweep_verification.as_ref().is_some_and(|v| v.ok));
    // Exact P0-02 union: ONLY cycles 0, 3, 4 (with 0-sentinel preserved on mock_pub_3, ZERO leak from rejected 1, 2, 5!)
    assert_eq!(
        win_3.wave_candidate.pinned_venue_versions,
        vec![("maker-p".to_string(), 5)]
    );
    assert_eq!(
        win_3.wave_candidate.shared_state_versions,
        vec![
            (format!("{mock_pub_1:#x}"), 1),
            (format!("{mock_pub_2:#x}"), 2),
            (format!("{mock_pub_3:#x}"), 0),
        ]
    );

    // Case 2b: Real BotVM v5 REVM 2-cycle same-direction shared PropAMM packing also succeeds!
    let cands_2cycle = vec![cands_3cycle[0].clone(), cands_3cycle[3].clone()];
    let out_2 = packer.settle_and_pack_wave(Some(revm.as_ref()), &ctx_10g, &cands_2cycle, &clock)?;
    let win_2 = out_2.winner.ok_or("expected 2-cycle packed winner")?;
    assert_eq!(win_2.kind, WaveSettlementWinnerKind::PackedMultiCycle0x16);
    assert_eq!(win_2.selected_cycle_indices, vec![0, 3]);
    assert_eq!(win_2.wave_candidate.gross_profit_wei, p1 + p2);

    // Case 1b: Curve `extraResourcePools` conflict MUST block packing in real REVM!
    let cands_curve_conflict = vec![
        mk_settle_cand(0, vec!["curve-meta"], &r_curve_m, p1, cd1.clone(), deps_of("maker-c1", 1, mock_pub_1, 1), None),
        mk_settle_cand(1, vec!["curve-base"], &r_curve_b, p2, cd2.clone(), deps_of("maker-c2", 2, mock_pub_2, 2), None),
    ];
    let out_curve = packer.settle_and_pack_wave(Some(revm.as_ref()), &ctx_10g, &cands_curve_conflict, &clock)?;
    assert!(!out_curve.packed_attempted);
    let win_curve = out_curve.winner.ok_or("expected single fallback for Curve conflict")?;
    assert_eq!(win_curve.kind, WaveSettlementWinnerKind::SingleCycle);
    assert_eq!(win_curve.selected_cycle_indices, vec![0]);

    // Case 6: Gate 2 worst-case gas survival guard rejects unsafe 3-cycle / 2-cycle pack at high base fee!
    let ctx_high_bf = default_settlement_ctx(
        SYNTH_PARENT_HASH,
        default_synth_target_env(250_000_000_000), // 250 gwei
        250_000_000_000,
        Vec::new(),
        None,
        clock.now_unix_ms(),
    );
    let out_gate2 = packer.settle_and_pack_wave(Some(revm.as_ref()), &ctx_high_bf, &cands_3cycle, &clock)?;
    assert!(out_gate2.packed_attempted);
    assert!(
        out_gate2.packed_rejected_reason.is_some(),
        "Gate 2 MUST reject unsafe packed bundle at 250 gwei"
    );
    let win_gate2 = out_gate2.winner.ok_or("expected safe single fallback under Gate 2")?;
    assert_eq!(win_gate2.kind, WaveSettlementWinnerKind::SingleCycle);
    assert_eq!(win_gate2.selected_cycle_indices, vec![0]);
    assert_eq!(
        win_gate2.wave_candidate.shared_state_versions,
        vec![(format!("{mock_pub_1:#x}"), 1)]
    );

    // Case 7: Cumulative shared flashloan borrow cap (100 WETH on morpho-v1):
    // cyc 0 borrows 60 WETH + cyc 3 borrows 35 WETH = 95 <= 100 PASS; cyc 4 borrows 20 WETH -> 115 > 100 REJECT!
    let cap_100 = U256::from(100u128) * one_eth;
    let fl_morpho = |amt_eth: u128| {
        Some(FlashloanBorrowUsage {
            provider_key: "morpho-flash:morpho-v1".into(),
            borrow_token: WETH_ADDRESS,
            borrow_amount_in: U256::from(amt_eth) * one_eth,
            available_borrow_cap: Some(cap_100),
        })
    };
    let cands_fl = vec![
        mk_settle_cand(0, vec!["pub-1", "prop-p-fwd"], &r_pub1, p1, cd1.clone(), deps_of("maker-p", 5, mock_pub_1, 1), fl_morpho(60)),
        mk_settle_cand(3, vec!["pub-2", "prop-p-fwd"], &r_pub2, p2, cd2.clone(), deps_of("maker-p", 5, mock_pub_2, 2), fl_morpho(35)),
        mk_settle_cand(4, vec!["pub-3", "prop-p-fwd"], &r_pub3, p3, cd3, deps_of("maker-p", 5, mock_pub_3, 0), fl_morpho(20)),
    ];
    let out_fl = packer.settle_and_pack_wave(Some(revm.as_ref()), &ctx_10g, &cands_fl, &clock)?;
    let win_fl = out_fl.winner.ok_or("expected 2-cycle flashloan-capped pack")?;
    assert_eq!(win_fl.kind, WaveSettlementWinnerKind::PackedMultiCycle0x16);
    assert_eq!(
        win_fl.selected_cycle_indices,
        vec![0, 3],
        "3rd cycle exceeding cumulative 100 WETH Morpho cap MUST be rejected while 60+35=95 WETH packs cleanly!"
    );
    assert_eq!(win_fl.wave_candidate.gross_profit_wei, p1 + p2);
    assert_eq!(
        win_fl.wave_candidate.shared_state_versions,
        vec![
            (format!("{mock_pub_1:#x}"), 1),
            (format!("{mock_pub_2:#x}"), 2),
        ],
        "rejected over-cap cycle 4 MUST NOT leak into P0-02 shared_state_versions!"
    );

    // Over-cap even on 2nd cycle (60 + 50 = 110 > 100) -> NO pack attempted, clean single-cycle winner!
    let cands_fl_over2 = vec![
        mk_settle_cand(0, vec!["pub-1", "prop-p-fwd"], &r_pub1, p1, cd1, deps_of("maker-p", 5, mock_pub_1, 1), fl_morpho(60)),
        mk_settle_cand(3, vec!["pub-2", "prop-p-fwd"], &r_pub2, p2, cd2, deps_of("maker-p", 5, mock_pub_2, 2), fl_morpho(50)),
    ];
    let out_fl_over2 = packer.settle_and_pack_wave(Some(revm.as_ref()), &ctx_10g, &cands_fl_over2, &clock)?;
    assert!(!out_fl_over2.packed_attempted);
    let win_fl_over2 = out_fl_over2.winner.ok_or("expected single fallback when 2nd exceeds flashloan cap")?;
    assert_eq!(win_fl_over2.kind, WaveSettlementWinnerKind::SingleCycle);
    assert_eq!(win_fl_over2.selected_cycle_indices, vec![0]);

    // Verify conflict-aware fine selection also recognizes same-direction PropAMM partners (<= 3)
    // while rejecting opposite-direction & 4th same-PropAMM cycles!
    let fine_cands = vec![
        FineSelectionCandidate {
            index: 0,
            conflict_resources: r_pub1.all_public_conflict_resources(),
            prop_amm_legs: r_pub1.prop_amm_legs.clone(),
        },
        FineSelectionCandidate {
            index: 1,
            conflict_resources: r_pub1.all_public_conflict_resources(),
            prop_amm_legs: r_pub1.prop_amm_legs.clone(),
        },
        FineSelectionCandidate {
            index: 2,
            conflict_resources: r_pub1.all_public_conflict_resources(),
            prop_amm_legs: r_pub1.prop_amm_legs.clone(),
        },
        // Rank #3: opposite direction PropAMM -> NOT a valid pack partner for Rank #0!
        FineSelectionCandidate {
            index: 3,
            conflict_resources: r_opp.all_public_conflict_resources(),
            prop_amm_legs: r_opp.prop_amm_legs.clone(),
        },
        // Rank #4 & #5: 2nd & 3rd same-direction PropAMM partners -> MUST be selected!
        FineSelectionCandidate {
            index: 4,
            conflict_resources: r_pub2.all_public_conflict_resources(),
            prop_amm_legs: r_pub2.prop_amm_legs.clone(),
        },
        FineSelectionCandidate {
            index: 5,
            conflict_resources: r_pub3.all_public_conflict_resources(),
            prop_amm_legs: r_pub3.prop_amm_legs.clone(),
        },
        // Rank #6: 4th same-direction PropAMM -> exceeds MAX_SHARED_PROP_AMM_PACK (3) -> NOT selected!
        FineSelectionCandidate {
            index: 6,
            conflict_resources: r_pub4.all_public_conflict_resources(),
            prop_amm_legs: r_pub4.prop_amm_legs.clone(),
        },
    ];
    let (_, fine_picked) = select_conflict_aware_fine_candidates(&fine_cands, true, None);
    assert_eq!(
        fine_picked,
        vec![0, 1, 2, 4, 5],
        "conflict-aware fine selection must pick Top 3 + 2nd/3rd same-dir PropAMM partners and exclude opposite-dir (#3) and 4th same-PropAMM (#6)!"
    );

    Ok(())
}

/// Builds pure-EVM runtime bytecode that deterministically burns `burn_iters * 39` gas before
/// transferring `amount` of `token` to `msg.sender` (simulating realistic ~150k..200k mainnet swap
/// gas on real BotVM v5 REVM bytecode!).
fn build_gas_burning_erc20_payout_pool_code(
    token: Address,
    amount: U256,
    burn_iters: u16,
) -> Vec<u8> {
    let mut code = Vec::new();
    if burn_iters > 0 {
        let be = burn_iters.to_be_bytes();
        // 00: PUSH2 burn_iters
        code.extend_from_slice(&[0x61, be[0], be[1]]);
        // 03: JUMPDEST (loop_pc = 3); DUP1; ISZERO; PUSH1 16 (done_pc); JUMPI
        code.extend_from_slice(&[0x5b, 0x80, 0x15, 0x60, 0x10, 0x57]);
        // 09: PUSH1 1; SWAP1; SUB; PUSH1 3; JUMP
        code.extend_from_slice(&[0x60, 0x01, 0x90, 0x03, 0x60, 0x03, 0x56]);
        // 16: JUMPDEST (done_pc = 16); POP
        code.extend_from_slice(&[0x5b, 0x50]);
    }
    // mem[0..4] = 0xa9059cbb (transfer(address,uint256))
    code.extend_from_slice(&[0x63, 0xa9, 0x05, 0x9c, 0xbb]);
    code.extend_from_slice(&[0x60, 0xe0, 0x1b, 0x60, 0x00, 0x52]);
    // mem[4..36] = msg.sender
    code.extend_from_slice(&[0x33, 0x60, 0x04, 0x52]);
    // mem[36..68] = amount
    code.push(0x7f);
    code.extend_from_slice(&amount.to_be_bytes::<32>());
    code.extend_from_slice(&[0x60, 0x24, 0x52]);
    // CALL(gas, token, 0, 0, 0x44, 0, 0)
    code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0x60, 0x44, 0x60, 0x00, 0x60, 0x00]);
    code.push(0x73);
    code.extend_from_slice(token.as_slice());
    code.extend_from_slice(&[0x5a, 0xf1, 0x15]);
    let revert_pc = (code.len() + 5) as u16;
    let rev_be = revert_pc.to_be_bytes();
    code.extend_from_slice(&[0x61, rev_be[0], rev_be[1], 0x57, 0x00, 0x5b]);
    code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0xfd]);
    code
}

/// Simulates exact final signed tx calldata on real deployed BotVM v5 REVM bytecode with optional
/// pool code overrides (e.g., early revert or infinite-loop OOG) and returns
/// `(status_ok, tx_gas_used, coinbase_eth_gain, owner_net_eth_after_gas_signed)`.
fn simulate_real_botvm_v5_tx_balances(
    revm: &RevmCoreInner,
    base_fee: u64,
    gas_limit: u64,
    calldata: &Bytes,
    extra_overrides: Vec<WireMdbxAccountOverride>,
) -> Result<(bool, u64, U256, BigInt), String> {
    use mev_revm::revm_types::{WireVictimCallInput, WireVictimTxSimReq};

    let pre_owner = U256::from(50_000_000_000_000_000_000u128);
    let pre_coinbase = U256::from(10_000_000_000_000_000_000u128);
    let mut overrides = vec![WireMdbxAccountOverride {
        address: TITAN_COINBASE,
        balance: Some(pre_coinbase),
        nonce: Some(1),
        inline_code: None,
        code_bundle_id: None,
        state_clear: false,
        state_diff: Vec::new(),
    }];
    overrides.extend(extra_overrides);

    let sim = revm.simulate_victim_tx_inproc(&WireVictimTxSimReq {
        chain_id: 1,
        parent_hash: SYNTH_PARENT_HASH,
        target_env: default_synth_target_env(base_fee),
        blob_base_fee: None,
        raw_tx: Bytes::new(),
        call_input: Some(WireVictimCallInput {
            from: BOTVM_OWNER,
            to: Some(BOTVM_EXECUTOR),
            data: calldata.clone(),
            value: U256::ZERO,
            gas_limit,
            gas_price: Some(u128::from(base_fee)),
            nonce: None,
        }),
        base_overrides: overrides,
        enforce_hot_pool_tier: None,
    })?;
    if !sim.ok {
        return Err(format!("victim sim infra err: {:?}", sim.revert_reason));
    }
    let ok = sim.status && !sim.reverted;
    let post_coinbase = sim
        .state_diff
        .accounts
        .get(&TITAN_COINBASE)
        .and_then(|a| a.balance)
        .unwrap_or(pre_coinbase);
    let post_owner = sim
        .state_diff
        .accounts
        .get(&BOTVM_OWNER)
        .and_then(|a| a.balance)
        .unwrap_or(pre_owner);
    let cb_gain = post_coinbase.saturating_sub(pre_coinbase);
    let owner_net = u256_to_bigint(post_owner) - u256_to_bigint(pre_owner);
    Ok((ok, sim.gas_used, cb_gain, owner_net))
}

// ============================================================================
// C14.1 ②a Mandatory Tests: Gate 2 All-Child Standalone Survival + Dynamic 0x17
// Floor (Zero Silent Bid Tax + Real BotVM v5 REVM Zero-Loss Across All Subsets)
// ============================================================================

#[test]
fn c14_1_pack_gate2_rejects_secondary_standalone_min_profit_revert() -> Result<(), String> {
    let clock = VirtualClock::new(1_798_217_800_000);
    let base_fee: u64 = 100_000_000; // 0.1 gwei
    let min_net = U256::from(1_000_000_000_000u64); // 1.00 µE
    let ueth = |hundredths_ueth: u64| U256::from(hundredths_ueth) * U256::from(10_000_000_000u64);

    // CL-26735302 exact numbers:
    // - Primary Pool A: 80.00 µE (~165k inner gas -> gas_limit ~241k)
    // - Weak Secondary Pool B (CL-26735302 exact 31.65 µE!): individually profitable (~13 µE net
    //   standalone), AND Primary easily survives Pool B OOG, BUT if Primary fails (OOG ~241k),
    //   Pool B's 31.65 µE reverts "min profit" inside deployed BotVM v5 0x17!
    // - Safe Secondary Pool C: 60.00 µE (~155k inner gas -> survives even Primary OOG!)
    let pool_a = address!("111111111111111111111111111111111111c140");
    let pool_b_weak = address!("111111111111111111111111111111111111c141");
    let pool_c_safe = address!("111111111111111111111111111111111111c142");

    let profit_a = ueth(8_000); // 80.00 µE
    let profit_b_weak = ueth(3_165); // 31.65 µE (exact CL-26735302!)
    let profit_c_safe = ueth(6_000); // 60.00 µE

    let revm = seed_synthetic_revm_with_real_botvm_v5(&[
        (
            pool_a,
            U256::ZERO,
            Some(build_gas_burning_erc20_payout_pool_code(WETH_ADDRESS, profit_a, 3_400)),
            Vec::new(),
        ),
        (
            pool_b_weak,
            U256::ZERO,
            Some(build_gas_burning_erc20_payout_pool_code(WETH_ADDRESS, profit_b_weak, 3_200)),
            Vec::new(),
        ),
        (
            pool_c_safe,
            U256::ZERO,
            Some(build_gas_burning_erc20_payout_pool_code(WETH_ADDRESS, profit_c_safe, 3_200)),
            Vec::new(),
        ),
    ])?;

    let mk_cd = |pool: Address, tag: u8| -> Result<String, String> {
        let call = encode_call(&format!("{pool:#x}"), &[tag])?;
        let guard = encode_profit_delta_guard_v4(WETH_ADDRESS_HEX, &BigInt::from(1u8), &call)?;
        Ok(format!(
            "0x{}",
            hex::encode(build_raw_execute_calldata_bytes(&guard)?)
        ))
    };
    let cd_a = mk_cd(pool_a, 1)?;
    let cd_b = mk_cd(pool_b_weak, 2)?;
    let cd_c = mk_cd(pool_c_safe, 3)?;

    let funded_coinbase_override = vec![WireMdbxAccountOverride {
        address: TITAN_COINBASE,
        balance: Some(U256::from(10_000_000_000_000_000_000u128)),
        nonce: Some(1),
        inline_code: None,
        code_bundle_id: None,
        state_clear: false,
        state_diff: Vec::new(),
    }];

    let mk_cand = |idx: u32, pool: Address, gross: U256, raw_gas: u64, inner_gas: u64, cd: String| {
        SettlementCandidateInput {
            cycle_index: idx,
            edge_ids: vec![format!("edge-{idx}")],
            profit_token: WETH_ADDRESS,
            amount_in_raw: U256::from(1_000_000_000_000_000_000u128),
            gross_profit_weth: gross,
            simulated_profit_weth: Some(gross),
            raw_swap_gas_used: raw_gas,
            pre_refund_inner_gas_used: Some(inner_gas),
            standalone_tx_gas_measured: true,
            pre_weth_balance: Some(U256::from(1_000_000_000_000_000u64)),
            pre_balance_slot: Some(weth_balance_slot(BOTVM_EXECUTOR)),
            execute_calldata_hex: cd,
            conflict_resources: vec![format!("{pool:#x}")],
            prop_amm_legs: Vec::new(),
            flashloan_borrow: None,
            dependencies: WaveDependencyVersions::default(),
        }
    };

    let cand_a = mk_cand(0, pool_a, profit_a, 190_000, 165_000, cd_a);
    let cand_b_weak = mk_cand(1, pool_b_weak, profit_b_weak, 180_000, 155_000, cd_b);
    let cand_c_safe = mk_cand(2, pool_c_safe, profit_c_safe, 180_000, 155_000, cd_c);

    let packer = SettlementAndPacker::new(SettlementConfig {
        bribe_bps: 9_900,
        min_net_profit_wei: min_net,
        multi_cycle_packing_enabled: true,
        require_revm_verification_for_packed: true,
        verify_final_sweep_on_revm: true,
        ..SettlementConfig::default()
    });
    let ctx = default_settlement_ctx(
        SYNTH_PARENT_HASH,
        default_synth_target_env(base_fee),
        u128::from(base_fee),
        funded_coinbase_override,
        None,
        clock.now_unix_ms(),
    );

    // 1. Packing [Primary A (80 µE), Weak Secondary B (31.65 µE)] MUST reject B at Gate 2 and fall
    //    back cleanly to SingleCycle(0) without burning REVM latency!
    let out_ab = packer.settle_and_pack_wave(
        Some(revm.as_ref()),
        &ctx,
        &[cand_a.clone(), cand_b_weak.clone()],
        &clock,
    )?;
    assert!(out_ab.packed_attempted);
    assert!(
        !out_ab.packed_revm_verified,
        "Gate 2 pre-check must reject unsafe secondary 31.65 µE BEFORE REVM verification"
    );
    assert_eq!(
        out_ab.packed_rejected_reason.as_deref(),
        Some("packed_failed_gate2_precheck")
    );
    let win_ab = out_ab.winner.ok_or("expected safe SingleCycle(0) fallback")?;
    assert_eq!(win_ab.kind, WaveSettlementWinnerKind::SingleCycle);
    assert_eq!(win_ab.selected_cycle_indices, vec![0]);

    // 2. Given [Primary A (80 µE), Weak B (31.65 µE), Safe C (60 µE)], Gate 2 rejects Weak B
    //    without poisoning the pack and cleanly emits PackedMultiCycle0x16([0, 2])!
    let out_abc = packer.settle_and_pack_wave(
        Some(revm.as_ref()),
        &ctx,
        &[cand_a, cand_b_weak, cand_c_safe],
        &clock,
    )?;
    assert!(out_abc.packed_attempted && out_abc.packed_revm_verified);
    let win_abc = out_abc.winner.ok_or("expected packed [0, 2] winner")?;
    assert_eq!(win_abc.kind, WaveSettlementWinnerKind::PackedMultiCycle0x16);
    assert_eq!(
        win_abc.selected_cycle_indices,
        vec![0, 2],
        "weak secondary 1 (31.65 µE) must be rejected while safe secondary 2 (60 µE) packs with primary 0!"
    );
    assert_eq!(win_abc.sweep_mode, Some(WethSweepEncodingMode::V5Dynamic0x17));

    // 3. Execute the EXACT final signed 0x17 calldata on REAL deployed BotVM v5 bytecode under ALL
    //    5 survival subsets (full pack, A early-revert, A OOG, C early-revert, C OOG) and prove
    //    ZERO "min profit" reverts AND owner_net >= min_net_profit_wei (ZERO LOSS) on EVERY ONE!
    let early_revert_code = Bytes::from_static(&[0x60, 0x00, 0x60, 0x00, 0xfd]);
    let oog_loop_code = Bytes::from_static(&[0x5b, 0x60, 0x00, 0x56]);
    let mk_ov = |addr: Address, code: &Bytes| {
        vec![WireMdbxAccountOverride {
            address: addr,
            balance: None,
            nonce: None,
            inline_code: Some(code.to_vec()),
            code_bundle_id: None,
            state_clear: false,
            state_diff: Vec::new(),
        }]
    };
    let min_net_bi = u256_to_bigint(min_net);
    let cases = [
        ("full_pack_a_and_c", Vec::new()),
        ("c_alone_a_early_revert", mk_ov(pool_a, &early_revert_code)),
        ("c_alone_a_oog_burn", mk_ov(pool_a, &oog_loop_code)),
        ("a_alone_c_early_revert", mk_ov(pool_c_safe, &early_revert_code)),
        ("a_alone_c_oog_burn", mk_ov(pool_c_safe, &oog_loop_code)),
    ];
    for (label, ovs) in cases {
        let (ok, gas_used, cb_gain, owner_net) = simulate_real_botvm_v5_tx_balances(
            revm.as_ref(),
            base_fee,
            win_abc.wave_candidate.gas_limit,
            &win_abc.wave_candidate.calldata,
            ovs,
        )?;
        assert!(
            ok,
            "real BotVM v5 0x17 MUST NOT revert under {label} (gas_used={gas_used})"
        );
        assert!(cb_gain > U256::ZERO, "{label}: coinbase must receive positive bribe");
        assert!(
            owner_net >= min_net_bi,
            "{label}: zero-loss violated on real BotVM v5! owner_net={owner_net} < min_net={min_net_bi} (gas_used={gas_used})"
        );
    }

    Ok(())
}

#[test]
fn c14_1_pack_floor_does_not_tax_surviving_primary() -> Result<(), String> {
    let clock = VirtualClock::new(1_798_217_810_000);
    let base_fee: u64 = 200_000_000; // 0.2 gwei (each ~200k-gas cycle costs ~40 µETH!)
    let min_net = U256::from(1_000_000_000_000u64); // 1.00 µE
    let ueth = |micro_eth: u64| U256::from(micro_eth) * U256::from(1_000_000_000_000u64);

    let pool_a = address!("111111111111111111111111111111111111c150");
    let pool_b = address!("111111111111111111111111111111111111c151");
    let profit_a = ueth(160); // 160 µE
    let profit_b = ueth(140); // 140 µE

    // Each pool burns ~4,600 * 39 ≈ 180k gas + WETH transfer (~25k) ≈ 205k inner gas on real EVM!
    let revm = seed_synthetic_revm_with_real_botvm_v5(&[
        (
            pool_a,
            U256::ZERO,
            Some(build_gas_burning_erc20_payout_pool_code(WETH_ADDRESS, profit_a, 4_600)),
            Vec::new(),
        ),
        (
            pool_b,
            U256::ZERO,
            Some(build_gas_burning_erc20_payout_pool_code(WETH_ADDRESS, profit_b, 4_600)),
            Vec::new(),
        ),
    ])?;

    let mk_cd = |pool: Address, tag: u8| -> Result<String, String> {
        let call = encode_call(&format!("{pool:#x}"), &[tag])?;
        let guard = encode_profit_delta_guard_v4(WETH_ADDRESS_HEX, &BigInt::from(1u8), &call)?;
        Ok(format!(
            "0x{}",
            hex::encode(build_raw_execute_calldata_bytes(&guard)?)
        ))
    };
    let cd_a = mk_cd(pool_a, 1)?;
    let cd_b = mk_cd(pool_b, 2)?;

    let funded_coinbase_override = vec![WireMdbxAccountOverride {
        address: TITAN_COINBASE,
        balance: Some(U256::from(10_000_000_000_000_000_000u128)),
        nonce: Some(1),
        inline_code: None,
        code_bundle_id: None,
        state_clear: false,
        state_diff: Vec::new(),
    }];
    let ctx = default_settlement_ctx(
        SYNTH_PARENT_HASH,
        default_synth_target_env(base_fee),
        u128::from(base_fee),
        funded_coinbase_override,
        None,
        clock.now_unix_ms(),
    );

    // Measure true standalone single-cycle gas on real BotVM v5 REVM
    let packer = SettlementAndPacker::new(SettlementConfig {
        bribe_bps: 9_900,
        min_net_profit_wei: min_net,
        multi_cycle_packing_enabled: true,
        require_revm_verification_for_packed: true,
        verify_final_sweep_on_revm: true,
        ..SettlementConfig::default()
    });
    let ver_a = packer.verify_calldata_on_revm(
        revm.as_ref(),
        &ctx,
        &cd_a,
        WETH_ADDRESS,
        Some(weth_balance_slot(BOTVM_EXECUTOR)),
        1_000_000,
        &clock,
    )?;
    let ver_b = packer.verify_calldata_on_revm(
        revm.as_ref(),
        &ctx,
        &cd_b,
        WETH_ADDRESS,
        Some(weth_balance_slot(BOTVM_EXECUTOR)),
        1_000_000,
        &clock,
    )?;
    assert!(ver_a.ok && ver_b.ok);

    let cand_a = SettlementCandidateInput {
        cycle_index: 0,
        edge_ids: vec!["edge-a".into()],
        profit_token: WETH_ADDRESS,
        amount_in_raw: U256::from(1_000_000_000_000_000_000u128),
        gross_profit_weth: profit_a,
        simulated_profit_weth: Some(profit_a),
        raw_swap_gas_used: ver_a.gas_used,
        pre_refund_inner_gas_used: ver_a.pre_refund_inner_gas_used,
        standalone_tx_gas_measured: true,
        pre_weth_balance: Some(U256::from(1_000_000_000_000_000u64)),
        pre_balance_slot: Some(weth_balance_slot(BOTVM_EXECUTOR)),
        execute_calldata_hex: cd_a,
        conflict_resources: vec![format!("{pool_a:#x}")],
        prop_amm_legs: Vec::new(),
        flashloan_borrow: None,
        dependencies: WaveDependencyVersions::default(),
    };
    let cand_b = SettlementCandidateInput {
        cycle_index: 1,
        edge_ids: vec!["edge-b".into()],
        profit_token: WETH_ADDRESS,
        amount_in_raw: U256::from(1_000_000_000_000_000_000u128),
        gross_profit_weth: profit_b,
        simulated_profit_weth: Some(profit_b),
        raw_swap_gas_used: ver_b.gas_used,
        pre_refund_inner_gas_used: ver_b.pre_refund_inner_gas_used,
        standalone_tx_gas_measured: true,
        pre_weth_balance: Some(U256::from(1_000_000_000_000_000u64)),
        pre_balance_slot: Some(weth_balance_slot(BOTVM_EXECUTOR)),
        execute_calldata_hex: cd_b,
        conflict_resources: vec![format!("{pool_b:#x}")],
        prop_amm_legs: Vec::new(),
        flashloan_borrow: None,
        dependencies: WaveDependencyVersions::default(),
    };

    // 1. Settle primary single-cycle baseline and packed 0x16 bundle on real BotVM v5 REVM!
    let single_out = packer.settle_and_pack_wave(
        Some(revm.as_ref()),
        &ctx,
        std::slice::from_ref(&cand_a),
        &clock,
    )?;
    let single_win = single_out.winner.ok_or("expected single winner")?;
    let packed_out = packer.settle_and_pack_wave(
        Some(revm.as_ref()),
        &ctx,
        &[cand_a, cand_b],
        &clock,
    )?;
    let packed_win = packed_out.winner.ok_or("expected packed winner")?;
    assert_eq!(packed_win.kind, WaveSettlementWinnerKind::PackedMultiCycle0x16);
    assert_eq!(packed_win.sweep_mode, Some(WethSweepEncodingMode::V5Dynamic0x17));

    // 2. Execute real BotVM v5 bytecode on REVM for:
    //    (a) single primary baseline,
    //    (b) full packed 0x16+0x17 bundle,
    //    (c) packed bundle when Secondary Pool B reverts early (ONLY Primary A survives!),
    //    (d) packed bundle when Secondary Pool B OOGs (burns full child gas_limit!),
    //    (e) packed bundle when Primary Pool A reverts early (ONLY Secondary B survives!),
    //    (f) packed bundle when Primary Pool A OOGs (burns full child gas_limit!).
    let (ok_single, _, cb_single, net_single) = simulate_real_botvm_v5_tx_balances(
        revm.as_ref(),
        base_fee,
        single_win.wave_candidate.gas_limit,
        &single_win.wave_candidate.calldata,
        Vec::new(),
    )?;
    assert!(ok_single && net_single >= u256_to_bigint(min_net));

    let (ok_full, gas_full, cb_full, net_full) = simulate_real_botvm_v5_tx_balances(
        revm.as_ref(),
        base_fee,
        packed_win.wave_candidate.gas_limit,
        &packed_win.wave_candidate.calldata,
        Vec::new(),
    )?;
    assert!(ok_full, "full packed 0x17 tx must succeed on real BotVM v5");
    assert!(
        cb_full > cb_single,
        "full pack real on-chain coinbase payout ({cb_full}) MUST strictly beat primary single ({cb_single})"
    );
    assert!(
        net_full >= u256_to_bigint(min_net),
        "full pack real on-chain owner net ({net_full}) MUST be >= min_net (zero-loss!)"
    );

    let early_revert_code = Bytes::from_static(&[0x60, 0x00, 0x60, 0x00, 0xfd]);
    let oog_loop_code = Bytes::from_static(&[0x5b, 0x60, 0x00, 0x56]);
    let mk_ov = |addr: Address, code: &Bytes| {
        vec![WireMdbxAccountOverride {
            address: addr,
            balance: None,
            nonce: None,
            inline_code: Some(code.to_vec()),
            code_bundle_id: None,
            state_clear: false,
            state_diff: Vec::new(),
        }]
    };

    // Primary survives alone while Secondary B reverts early:
    let (ok_p_early, gas_p_early, cb_p_early, net_p_early) = simulate_real_botvm_v5_tx_balances(
        revm.as_ref(),
        base_fee,
        packed_win.wave_candidate.gas_limit,
        &packed_win.wave_candidate.calldata,
        mk_ov(pool_b, &early_revert_code),
    )?;
    assert!(ok_p_early, "primary-only (B early revert) must succeed on real BotVM v5");
    assert!(
        net_p_early >= u256_to_bigint(min_net),
        "primary-only (B early revert) zero-loss violated: net={net_p_early}"
    );
    // Compute what OLD locked full-pack floor (`gas_full * base_fee`) would have paid to coinbase
    // when only Primary A (160 µE) survived:
    let old_locked_floor_wei = U256::from(gas_full) * U256::from(base_fee);
    let old_locked_dist = profit_a.saturating_sub(old_locked_floor_wei);
    let old_locked_cb_bid = ((old_locked_dist * U256::from(9_900u64)) / U256::from(10_000u64))
        .min(old_locked_dist.saturating_sub(min_net));
    let tax_saved = cb_p_early.saturating_sub(old_locked_cb_bid);
    assert!(
        tax_saved >= ueth(30),
        "real BotVM v5 surviving primary coinbase bid ({cb_p_early}) MUST eliminate >= 30 µETH of old locked-floor tax (old={old_locked_cb_bid}, saved={tax_saved}, gas_p_early={gas_p_early}, gas_full={gas_full})"
    );
    // Surviving primary bid should stay within a small 0x16 dispatch/calldata delta of standalone single primary!
    assert!(
        cb_p_early + ueth(10) >= cb_single,
        "surviving primary real 0x17 bid ({cb_p_early}) should not be taxed vs standalone primary single ({cb_single})"
    );

    // Verify remaining 3 failure/OOG survival subsets on REAL BotVM v5 bytecode!
    for (label, ovs) in [
        ("primary_only_b_oog", mk_ov(pool_b, &oog_loop_code)),
        ("secondary_only_a_early_revert", mk_ov(pool_a, &early_revert_code)),
        ("secondary_only_a_oog", mk_ov(pool_a, &oog_loop_code)),
    ] {
        let (ok, gas_used, cb_gain, owner_net) = simulate_real_botvm_v5_tx_balances(
            revm.as_ref(),
            base_fee,
            packed_win.wave_candidate.gas_limit,
            &packed_win.wave_candidate.calldata,
            ovs,
        )?;
        assert!(ok, "{label}: real BotVM v5 0x17 must survive without reverting (gas={gas_used})");
        assert!(cb_gain > U256::ZERO, "{label}: positive coinbase payout required");
        assert!(
            owner_net >= u256_to_bigint(min_net),
            "{label}: zero-loss violated on real BotVM v5! owner_net={owner_net} < min_net={min_net} (gas={gas_used})"
        );
    }

    // Razor-edge zero-loss proof at `bribe_bps = 10_000` (100% share -> `bribeWei == distributable - min_net`
    // with ZERO percentage cushion on owner payout!): EVERY survival subset MUST still yield
    // `owner_net >= min_net` on real 24,042-byte deployed BotVM v5 bytecode!
    let packer_100pct = SettlementAndPacker::new(SettlementConfig {
        bribe_bps: 10_000,
        min_net_profit_wei: min_net,
        multi_cycle_packing_enabled: true,
        require_revm_verification_for_packed: true,
        verify_final_sweep_on_revm: true,
        ..SettlementConfig::default()
    });
    let cand_a_100 = SettlementCandidateInput {
        cycle_index: 0,
        edge_ids: vec!["edge-a".into()],
        profit_token: WETH_ADDRESS,
        amount_in_raw: U256::from(1_000_000_000_000_000_000u128),
        gross_profit_weth: profit_a,
        simulated_profit_weth: Some(profit_a),
        raw_swap_gas_used: ver_a.gas_used,
        pre_refund_inner_gas_used: ver_a.pre_refund_inner_gas_used,
        standalone_tx_gas_measured: true,
        pre_weth_balance: Some(U256::from(1_000_000_000_000_000u64)),
        pre_balance_slot: Some(weth_balance_slot(BOTVM_EXECUTOR)),
        execute_calldata_hex: mk_cd(pool_a, 1)?,
        conflict_resources: vec![format!("{pool_a:#x}")],
        prop_amm_legs: Vec::new(),
        flashloan_borrow: None,
        dependencies: WaveDependencyVersions::default(),
    };
    let cand_b_100 = SettlementCandidateInput {
        cycle_index: 1,
        edge_ids: vec!["edge-b".into()],
        profit_token: WETH_ADDRESS,
        amount_in_raw: U256::from(1_000_000_000_000_000_000u128),
        gross_profit_weth: profit_b,
        simulated_profit_weth: Some(profit_b),
        raw_swap_gas_used: ver_b.gas_used,
        pre_refund_inner_gas_used: ver_b.pre_refund_inner_gas_used,
        standalone_tx_gas_measured: true,
        pre_weth_balance: Some(U256::from(1_000_000_000_000_000u64)),
        pre_balance_slot: Some(weth_balance_slot(BOTVM_EXECUTOR)),
        execute_calldata_hex: mk_cd(pool_b, 2)?,
        conflict_resources: vec![format!("{pool_b:#x}")],
        prop_amm_legs: Vec::new(),
        flashloan_borrow: None,
        dependencies: WaveDependencyVersions::default(),
    };
    let packed_100 = packer_100pct
        .settle_and_pack_wave(Some(revm.as_ref()), &ctx, &[cand_a_100, cand_b_100], &clock)?
        .winner
        .ok_or("expected 100%-share packed winner")?;
    assert_eq!(packed_100.kind, WaveSettlementWinnerKind::PackedMultiCycle0x16);
    for (label, ovs) in [
        ("100pct_full_pack", Vec::new()),
        ("100pct_primary_b_early_revert", mk_ov(pool_b, &early_revert_code)),
        ("100pct_primary_b_oog", mk_ov(pool_b, &oog_loop_code)),
        ("100pct_secondary_a_early_revert", mk_ov(pool_a, &early_revert_code)),
        ("100pct_secondary_a_oog", mk_ov(pool_a, &oog_loop_code)),
    ] {
        let (ok, gas_used, cb_gain, owner_net) = simulate_real_botvm_v5_tx_balances(
            revm.as_ref(),
            base_fee,
            packed_100.wave_candidate.gas_limit,
            &packed_100.wave_candidate.calldata,
            ovs,
        )?;
        assert!(ok, "{label}: 100%-share real BotVM v5 0x17 must survive (gas={gas_used})");
        assert!(cb_gain > U256::ZERO, "{label}: positive coinbase payout required");
        assert!(
            owner_net >= u256_to_bigint(min_net),
            "{label}: razor-edge zero-loss violated on real BotVM v5! owner_net={owner_net} < min_net={min_net} (gas={gas_used})"
        );
    }

    Ok(())
}

// ============================================================================
// C14.2 Group B Mandatory Regression Tests:
// 1. Heterogeneous 0x16 Gate 2 fix (26737452 seq=1914..1920 -> +41.7% bid lift)
// 2. Multi-Pair Independent-Oracle PropAMM Packing (26737134 Goliath -> +65% lift)
// 3. Strict Same-Pair PropAMM & Shared Public Pool Conflict Preservation
// ============================================================================

#[test]
fn c14_2_pack_admits_26737452_heterogeneous_0x16_for_41pct_bid_lift() -> Result<(), String> {
    let clock = VirtualClock::new(1_798_217_900_000);
    // Exact 26737452 seq=1914 mainnet parameters from dryrun-c14-1 CQ2:
    // - next_base_fee = 715_396_907 wei (0.7154 gwei), min_net = 1.00 µE
    // - Primary c0 (Metric:0xc31d + V4:0x8366b1): ~710k inner gas (~922k cap), 799.67 µE gross
    // - Secondary c1 (0xe0554a47 + ElZorro): ~161k inner gas (~218k cap), 228.26 µE gross
    // - Dust Secondary c2_dust: ~161k inner gas, 140.00 µE gross (< standalone 0x17 cost) -> REJECT
    let base_fee: u64 = 715_396_907;
    let min_net = U256::from(1_000_000_000_000u64); // 1.00 µE

    let pool_c0 = address!("1111111111111111111111111111111111114520");
    let pool_c1 = address!("1111111111111111111111111111111111114521");
    let pool_c2_dust = address!("1111111111111111111111111111111111114522");

    let profit_c0 = U256::from(799_665_235_484_780u128); // 799.67 µE
    let profit_c1 = U256::from(228_259_186_475_806u128); // 228.26 µE
    let profit_c2_dust = U256::from(140_000_000_000_000u128); // 140.00 µE (dust)

    // Calibrated burn loops on real deployed BotVM v5 REVM:
    // 17_000 * 40 ≈ 680k + ~29k WETH transfer ≈ ~709k inner gas for c0
    // 3_300  * 40 ≈ 132k + ~29k WETH transfer ≈ ~161k inner gas for c1 & c2_dust
    let revm = seed_synthetic_revm_with_real_botvm_v5(&[
        (
            pool_c0,
            U256::ZERO,
            Some(build_gas_burning_erc20_payout_pool_code(
                WETH_ADDRESS,
                profit_c0,
                17_000,
            )),
            Vec::new(),
        ),
        (
            pool_c1,
            U256::ZERO,
            Some(build_gas_burning_erc20_payout_pool_code(
                WETH_ADDRESS,
                profit_c1,
                3_300,
            )),
            Vec::new(),
        ),
        (
            pool_c2_dust,
            U256::ZERO,
            Some(build_gas_burning_erc20_payout_pool_code(
                WETH_ADDRESS,
                profit_c2_dust,
                3_300,
            )),
            Vec::new(),
        ),
    ])?;

    let mk_cd = |pool: Address, tag: u8| -> Result<String, String> {
        let call = encode_call(&format!("{pool:#x}"), &[tag])?;
        let guard = encode_profit_delta_guard_v4(WETH_ADDRESS_HEX, &BigInt::from(1u8), &call)?;
        Ok(format!(
            "0x{}",
            hex::encode(build_raw_execute_calldata_bytes(&guard)?)
        ))
    };
    let cd_c0 = mk_cd(pool_c0, 1)?;
    let cd_c1 = mk_cd(pool_c1, 2)?;
    let cd_c2_dust = mk_cd(pool_c2_dust, 3)?;

    let funded_coinbase_override = vec![WireMdbxAccountOverride {
        address: TITAN_COINBASE,
        balance: Some(U256::from(10_000_000_000_000_000_000u128)),
        nonce: Some(1),
        inline_code: None,
        code_bundle_id: None,
        state_clear: false,
        state_diff: Vec::new(),
    }];
    let ctx = default_settlement_ctx(
        SYNTH_PARENT_HASH,
        default_synth_target_env(base_fee),
        u128::from(base_fee),
        funded_coinbase_override,
        None,
        clock.now_unix_ms(),
    );

    let packer = SettlementAndPacker::new(SettlementConfig {
        bribe_bps: 9_900,
        min_net_profit_wei: min_net,
        multi_cycle_packing_enabled: true,
        require_revm_verification_for_packed: true,
        verify_final_sweep_on_revm: true,
        ..SettlementConfig::default()
    });

    // Measure exact standalone gas on real BotVM v5 REVM
    let ver_c0 = packer.verify_calldata_on_revm(
        revm.as_ref(),
        &ctx,
        &cd_c0,
        WETH_ADDRESS,
        Some(weth_balance_slot(BOTVM_EXECUTOR)),
        2_000_000,
        &clock,
    )?;
    let ver_c1 = packer.verify_calldata_on_revm(
        revm.as_ref(),
        &ctx,
        &cd_c1,
        WETH_ADDRESS,
        Some(weth_balance_slot(BOTVM_EXECUTOR)),
        1_000_000,
        &clock,
    )?;
    let ver_c2 = packer.verify_calldata_on_revm(
        revm.as_ref(),
        &ctx,
        &cd_c2_dust,
        WETH_ADDRESS,
        Some(weth_balance_slot(BOTVM_EXECUTOR)),
        1_000_000,
        &clock,
    )?;
    assert!(ver_c0.ok && ver_c1.ok && ver_c2.ok);

    let mk_cand = |idx: u32,
                   pool: Address,
                   gross: U256,
                   ver: &mev_core::settlement::PackedBundleVerificationResult,
                   cd: String| SettlementCandidateInput {
        cycle_index: idx,
        edge_ids: vec![format!("edge-26737452-{idx}")],
        profit_token: WETH_ADDRESS,
        amount_in_raw: U256::from(1_000_000_000_000_000_000u128),
        gross_profit_weth: gross,
        simulated_profit_weth: Some(gross),
        raw_swap_gas_used: ver.gas_used,
        pre_refund_inner_gas_used: ver.pre_refund_inner_gas_used,
        standalone_tx_gas_measured: true,
        pre_weth_balance: Some(U256::from(1_000_000_000_000_000u64)),
        pre_balance_slot: Some(weth_balance_slot(BOTVM_EXECUTOR)),
        execute_calldata_hex: cd,
        conflict_resources: vec![format!("{pool:#x}")],
        prop_amm_legs: Vec::new(),
        flashloan_borrow: None,
        dependencies: WaveDependencyVersions::default(),
    };

    let cand_c0 = mk_cand(0, pool_c0, profit_c0, &ver_c0, cd_c0);
    let cand_c1 = mk_cand(1, pool_c1, profit_c1, &ver_c1, cd_c1);
    let cand_c2_dust = mk_cand(2, pool_c2_dust, profit_c2_dust, &ver_c2, cd_c2_dust);

    // 1. Settle standalone Primary c0 baseline and standalone Secondary c1 (slot1) baseline.
    let single_c0 = packer
        .settle_and_pack_wave(Some(revm.as_ref()), &ctx, std::slice::from_ref(&cand_c0), &clock)?
        .winner
        .ok_or("expected standalone c0 winner")?;
    let single_c1_slot1 = packer
        .settle_and_pack_wave(Some(revm.as_ref()), &ctx, std::slice::from_ref(&cand_c1), &clock)?
        .winner
        .ok_or("expected standalone c1 (slot1) winner")?;

    // 2. Pack [c0 (709k, 799.7 µE), c1 (161k, 228.3 µE)] -> MUST ADMIT on C14.2!
    let packed_out = packer.settle_and_pack_wave(
        Some(revm.as_ref()),
        &ctx,
        &[cand_c0.clone(), cand_c1],
        &clock,
    )?;
    assert!(
        packed_out.packed_attempted && packed_out.packed_revm_verified,
        "26737452 heterogeneous [c0, c1] pack must pass Gate 2 pre-check & REVM verify (rejected={:?})",
        packed_out.packed_rejected_reason
    );
    let packed_win = packed_out.winner.ok_or("expected packed [0, 1] winner")?;
    assert_eq!(packed_win.kind, WaveSettlementWinnerKind::PackedMultiCycle0x16);
    assert_eq!(packed_win.selected_cycle_indices, vec![0, 1]);
    assert_eq!(packed_win.sweep_mode, Some(WethSweepEncodingMode::V5Dynamic0x17));
    assert_eq!(packed_win.wave_candidate.gross_profit_wei, profit_c0 + profit_c1);

    // 3. Verify real BotVM v5 on-chain 4-state dominance across ALL execution outcomes!
    let (ok_s0, _, cb_s0, net_s0) = simulate_real_botvm_v5_tx_balances(
        revm.as_ref(),
        base_fee,
        single_c0.wave_candidate.gas_limit,
        &single_c0.wave_candidate.calldata,
        Vec::new(),
    )?;
    assert!(ok_s0 && net_s0 >= u256_to_bigint(min_net));

    // State (1, 1): Both c0 + c1 land -> massive >= +35% (~+41.7%) real coinbase bid lift!
    let (ok_full, gas_full, cb_full, net_full) = simulate_real_botvm_v5_tx_balances(
        revm.as_ref(),
        base_fee,
        packed_win.wave_candidate.gas_limit,
        &packed_win.wave_candidate.calldata,
        Vec::new(),
    )?;
    assert!(ok_full, "State (1,1) full pack must succeed on real BotVM v5 (gas={gas_full})");
    assert!(
        net_full >= u256_to_bigint(min_net),
        "State (1,1) zero-loss violated: net={net_full}"
    );
    let bid_lift_bps = ((cb_full - cb_s0) * U256::from(10_000u64)) / cb_s0;
    assert!(
        bid_lift_bps >= U256::from(3_500u64),
        "26737452 heterogeneous pack MUST deliver >= +35% real coinbase bid lift (cb_s0={cb_s0}, cb_full={cb_full}, lift_bps={bid_lift_bps})"
    );

    let early_revert_code = Bytes::from_static(&[0x60, 0x00, 0x60, 0x00, 0xfd]);
    let oog_loop_code = Bytes::from_static(&[0x5b, 0x60, 0x00, 0x56]);
    let mk_ov = |addr: Address, code: &Bytes| {
        vec![WireMdbxAccountOverride {
            address: addr,
            balance: None,
            nonce: None,
            inline_code: Some(code.to_vec()),
            code_bundle_id: None,
            state_clear: false,
            state_diff: Vec::new(),
        }]
    };

    // State (1, 0): c1 early-revert AND c1 full OOG burn -> Primary c0 MUST ALWAYS survive!
    for (label, ovs) in [
        ("state_1_0_c1_early_revert", mk_ov(pool_c1, &early_revert_code)),
        ("state_1_0_c1_full_oog", mk_ov(pool_c1, &oog_loop_code)),
    ] {
        let (ok, gas_used, cb_gain, owner_net) = simulate_real_botvm_v5_tx_balances(
            revm.as_ref(),
            base_fee,
            packed_win.wave_candidate.gas_limit,
            &packed_win.wave_candidate.calldata,
            ovs,
        )?;
        assert!(ok, "{label}: Primary c0 MUST survive on real BotVM v5 (gas={gas_used})");
        assert!(cb_gain > U256::ZERO, "{label}: positive coinbase bid required");
        assert!(
            owner_net >= u256_to_bigint(min_net),
            "{label}: zero-loss violated! owner_net={owner_net} < min_net={min_net}"
        );
    }

    // State (0, 1a): c0 early-revert -> Secondary c1 survives cleanly inside 0x16 + dynamic 0x17!
    let (ok_01a, gas_01a, cb_01a, net_01a) = simulate_real_botvm_v5_tx_balances(
        revm.as_ref(),
        base_fee,
        packed_win.wave_candidate.gas_limit,
        &packed_win.wave_candidate.calldata,
        mk_ov(pool_c0, &early_revert_code),
    )?;
    assert!(ok_01a, "State (0,1a) c0 early-revert must let c1 land inside 0x16 (gas={gas_01a})");
    assert!(cb_01a > U256::ZERO && net_01a >= u256_to_bigint(min_net));

    // State (0, 1b): c0 full OOG burn (922k gas) -> 0x17 cleanly reverts "min profit" inside outer
    // Gate 1 gasLimit (0 wei bundle cost, zero loss), while slot1 standalone c1 lands cleanly!
    let (ok_01b, gas_01b, cb_01b, _) = simulate_real_botvm_v5_tx_balances(
        revm.as_ref(),
        base_fee,
        packed_win.wave_candidate.gas_limit,
        &packed_win.wave_candidate.calldata,
        mk_ov(pool_c0, &oog_loop_code),
    )?;
    assert!(!ok_01b && cb_01b.is_zero(), "State (0,1b) must atomically revert at 0 bribe");
    assert!(
        gas_01b < packed_win.wave_candidate.gas_limit,
        "Gate 1 1.3x headroom must allow clean 0x17 revert (gas_used={gas_01b} < gas_limit={})",
        packed_win.wave_candidate.gas_limit
    );
    let (ok_slot1, _, cb_slot1, net_slot1) = simulate_real_botvm_v5_tx_balances(
        revm.as_ref(),
        base_fee,
        single_c1_slot1.wave_candidate.gas_limit,
        &single_c1_slot1.wave_candidate.calldata,
        mk_ov(pool_c0, &oog_loop_code),
    )?;
    assert!(
        ok_slot1 && cb_slot1 > U256::ZERO && net_slot1 >= u256_to_bigint(min_net),
        "State (0,1b) C14.1 ②b slot1 standalone c1 MUST capture full standalone bid!"
    );

    // 4. Dust secondary c2_dust (140 µE < standalone 0x17 viability) MUST still be rejected!
    let dust_out = packer.settle_and_pack_wave(
        Some(revm.as_ref()),
        &ctx,
        &[cand_c0, cand_c2_dust],
        &clock,
    )?;
    assert!(dust_out.packed_attempted && !dust_out.packed_revm_verified);
    assert_eq!(
        dust_out.packed_rejected_reason.as_deref(),
        Some("packed_failed_gate2_precheck")
    );
    let dust_win = dust_out.winner.ok_or("expected safe SingleCycle(0) fallback")?;
    assert_eq!(dust_win.kind, WaveSettlementWinnerKind::SingleCycle);
    assert_eq!(dust_win.selected_cycle_indices, vec![0]);

    Ok(())
}

#[test]
fn c14_2_pack_allows_disjoint_pair_prop_amm_router_cycles_26737134() -> Result<(), String> {
    let clock = VirtualClock::new(1_798_217_910_000);
    // Exact 26737134 parameters (`baseFee = 0.3582 gwei`):
    // Multi-pair independent-oracle PropAMM router Goliath (`0x4367985a...`) exposes
    // independent WETH/USDT (`0xb0b0`) and WETH/USDC (`0x5f16`) oracles behind ONE router key.
    let base_fee: u64 = 358_202_603;
    let min_net = U256::from(1_000_000_000_000u64);
    let usdc: Address = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
    let usdt: Address = address!("dac17f958d2ee523a2206206994597c13d831ec7");
    let goliath_router = "1:0x4367985a63063fc970b009c6e599e9225181f551";

    let pub_usdt_5bp = address!("11b815efb8f581194ae79006d24e0d814b7697f6");
    let pub_usdt_3bp = address!("ba9abfdfb7c28e232d853d85c619e4248971aa31");
    let pub_usdc_3bp = address!("d6616239a0000000000000000000000000000001");
    let pub_usdc_5bp = address!("88e6a0c2ddd26feeb64f039a2c41296fcb3f5640");

    let g0 = U256::from(3_575_030_102_515_960u128); // 3.575 mE (W36 baseline)
    let g1 = U256::from(1_000_000_000_000_000u128); // 1.000 mE (USDT 3bp)
    let g2 = U256::from(935_181_620_065_322u128); // 0.935 mE (USDC 3bp)
    let g3 = U256::from(720_000_000_000_000u128); // 0.720 mE (USDC 5bp)

    let revm = seed_synthetic_revm_with_real_botvm_v5(&[
        (
            pub_usdt_5bp,
            U256::ZERO,
            Some(build_gas_burning_erc20_payout_pool_code(WETH_ADDRESS, g0, 3_500)),
            Vec::new(),
        ),
        (
            pub_usdt_3bp,
            U256::ZERO,
            Some(build_gas_burning_erc20_payout_pool_code(WETH_ADDRESS, g1, 3_500)),
            Vec::new(),
        ),
        (
            pub_usdc_3bp,
            U256::ZERO,
            Some(build_gas_burning_erc20_payout_pool_code(WETH_ADDRESS, g2, 3_500)),
            Vec::new(),
        ),
        (
            pub_usdc_5bp,
            U256::ZERO,
            Some(build_gas_burning_erc20_payout_pool_code(WETH_ADDRESS, g3, 3_500)),
            Vec::new(),
        ),
    ])?;

    let mk_cd = |pool: Address, tag: u8| -> Result<String, String> {
        let call = encode_call(&format!("{pool:#x}"), &[tag])?;
        let guard = encode_profit_delta_guard_v4(WETH_ADDRESS_HEX, &BigInt::from(1u8), &call)?;
        Ok(format!(
            "0x{}",
            hex::encode(build_raw_execute_calldata_bytes(&guard)?)
        ))
    };
    let cd0 = mk_cd(pub_usdt_5bp, 1)?;
    let cd1 = mk_cd(pub_usdt_3bp, 2)?;
    let cd2 = mk_cd(pub_usdc_3bp, 3)?;
    let cd3 = mk_cd(pub_usdc_5bp, 4)?;

    let leg_usdt = PropAmmLegUsage {
        pool_key: goliath_router.into(),
        token_in: WETH_ADDRESS,
        token_out: usdt,
        write_conflict_resources: vec![goliath_router.into()],
    };
    let leg_usdc = PropAmmLegUsage {
        pool_key: goliath_router.into(),
        token_in: WETH_ADDRESS,
        token_out: usdc,
        write_conflict_resources: vec![goliath_router.into()],
    };

    // 1. Confirm coarse un-scoped PackCompatibilityLedger blocked WETH/USDC after WETH/USDT,
    //    while pair-scoped keys are strictly distinct across pairs & identical across directions.
    let mut raw_ledger = PackCompatibilityLedger::new();
    assert!(raw_ledger.try_admit(
        &[format!("{pub_usdt_5bp:#x}")],
        std::slice::from_ref(&leg_usdt),
        None,
    ));
    assert!(
        !raw_ledger.can_admit(
            &[format!("{pub_usdc_3bp:#x}")],
            std::slice::from_ref(&leg_usdc),
            None,
        ),
        "coarse router-wide ledger rejected cross-pair Goliath WETH/USDC"
    );
    assert_ne!(
        pair_scoped_prop_amm_pool_key(goliath_router, WETH_ADDRESS, usdt),
        pair_scoped_prop_amm_pool_key(goliath_router, WETH_ADDRESS, usdc)
    );
    assert_eq!(
        pair_scoped_prop_amm_pool_key(goliath_router, WETH_ADDRESS, usdt),
        pair_scoped_prop_amm_pool_key(goliath_router, usdt, WETH_ADDRESS)
    );

    let funded_coinbase_override = vec![WireMdbxAccountOverride {
        address: TITAN_COINBASE,
        balance: Some(U256::from(10_000_000_000_000_000_000u128)),
        nonce: Some(1),
        inline_code: None,
        code_bundle_id: None,
        state_clear: false,
        state_diff: Vec::new(),
    }];
    let ctx = default_settlement_ctx(
        SYNTH_PARENT_HASH,
        default_synth_target_env(base_fee),
        u128::from(base_fee),
        funded_coinbase_override,
        None,
        clock.now_unix_ms(),
    );
    let packer = SettlementAndPacker::new(SettlementConfig {
        bribe_bps: 9_900,
        min_net_profit_wei: min_net,
        multi_cycle_packing_enabled: true,
        require_revm_verification_for_packed: true,
        verify_final_sweep_on_revm: true,
        ..SettlementConfig::default()
    });

    let mk_cand = |idx: u32,
                   pub_pool: Address,
                   leg: PropAmmLegUsage,
                   gross: U256,
                   cd: String,
                   venue: &str| SettlementCandidateInput {
        cycle_index: idx,
        edge_ids: vec![format!("goliath-{idx}"), format!("pub-{idx}")],
        profit_token: WETH_ADDRESS,
        amount_in_raw: U256::from(1_000_000_000_000_000_000u128),
        gross_profit_weth: gross,
        simulated_profit_weth: Some(gross),
        raw_swap_gas_used: 200_000,
        pre_refund_inner_gas_used: Some(175_000),
        standalone_tx_gas_measured: true,
        pre_weth_balance: Some(U256::from(1_000_000_000_000_000u64)),
        pre_balance_slot: Some(weth_balance_slot(BOTVM_EXECUTOR)),
        execute_calldata_hex: cd,
        conflict_resources: vec![format!("{pub_pool:#x}")],
        prop_amm_legs: vec![leg],
        flashloan_borrow: None,
        dependencies: WaveDependencyVersions {
            pinned_venue_versions: BTreeMap::from([(venue.to_string(), 7)]),
            shared_state_versions: BTreeMap::from([(format!("{pub_pool:#x}"), 1)]),
        },
    };

    let c0 = mk_cand(0, pub_usdt_5bp, leg_usdt.clone(), g0, cd0, "goliath-usdt");
    let c1 = mk_cand(1, pub_usdt_3bp, leg_usdt, g1, cd1, "goliath-usdt");
    let c2 = mk_cand(2, pub_usdc_3bp, leg_usdc.clone(), g2, cd2, "goliath-usdc");
    let c3 = mk_cand(3, pub_usdc_5bp, leg_usdc, g3, cd3, "goliath-usdc");

    let single_win = packer
        .settle_and_pack_wave(Some(revm.as_ref()), &ctx, std::slice::from_ref(&c0), &clock)?
        .winner
        .ok_or("expected single Goliath:USDT winner")?;
    let packed_out = packer.settle_and_pack_wave(
        Some(revm.as_ref()),
        &ctx,
        &[c0, c1, c2, c3],
        &clock,
    )?;
    assert!(packed_out.packed_attempted && packed_out.packed_revm_verified);
    let packed_win = packed_out.winner.ok_or("expected 4-cycle multi-pair Goliath pack")?;
    assert_eq!(packed_win.kind, WaveSettlementWinnerKind::PackedMultiCycle0x16);
    assert_eq!(
        packed_win.selected_cycle_indices,
        vec![0, 1, 2, 3],
        "Goliath:WETH/USDT (2 pools) + Goliath:WETH/USDC (2 pools) MUST pack all 4 disjoint cycles!"
    );
    assert_eq!(packed_win.packed_cycle_count, 4);
    assert_eq!(packed_win.wave_candidate.gross_profit_wei, g0 + g1 + g2 + g3);
    assert_eq!(
        packed_win.wave_candidate.pinned_venue_versions,
        vec![
            ("goliath-usdc".to_string(), 7),
            ("goliath-usdt".to_string(), 7),
        ]
    );

    // Execute final signed 0x17 tx on real deployed BotVM v5 REVM and verify >= +60% bid lift!
    let (ok_s, _, cb_s, net_s) = simulate_real_botvm_v5_tx_balances(
        revm.as_ref(),
        base_fee,
        single_win.wave_candidate.gas_limit,
        &single_win.wave_candidate.calldata,
        Vec::new(),
    )?;
    let (ok_p, _, cb_p, net_p) = simulate_real_botvm_v5_tx_balances(
        revm.as_ref(),
        base_fee,
        packed_win.wave_candidate.gas_limit,
        &packed_win.wave_candidate.calldata,
        Vec::new(),
    )?;
    assert!(ok_s && net_s >= u256_to_bigint(min_net));
    assert!(ok_p && net_p >= u256_to_bigint(min_net));
    let lift_bps = ((cb_p - cb_s) * U256::from(10_000u64)) / cb_s;
    assert!(
        lift_bps >= U256::from(6_000u64),
        "26737134 multi-pair Goliath 4-pool pack MUST achieve >= +60% real coinbase bid lift (cb_s={cb_s}, cb_p={cb_p}, lift_bps={lift_bps})"
    );

    Ok(())
}

#[test]
fn c14_2_pack_still_rejects_same_pair_prop_amm_and_shared_public_pool() -> Result<(), String> {
    let clock = VirtualClock::new(1_798_217_920_000);
    let base_fee: u64 = 358_202_603;
    let min_net = U256::from(1_000_000_000_000u64);
    let usdc: Address = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
    let usdt: Address = address!("dac17f958d2ee523a2206206994597c13d831ec7");
    let goliath_router = "1:0x4367985a63063fc970b009c6e599e9225181f551";

    let pub_1 = address!("1111111111111111111111111111111111117131");
    let pub_2 = address!("1111111111111111111111111111111111117132");
    let pub_3 = address!("1111111111111111111111111111111111117133");
    let pub_4 = address!("1111111111111111111111111111111111117134");

    let g_hi = U256::from(3_500_000_000_000_000u128);
    let g_lo = U256::from(1_500_000_000_000_000u128);
    let revm = seed_synthetic_revm_with_real_botvm_v5(&[
        (pub_1, U256::ZERO, Some(build_erc20_payout_pool_code(WETH_ADDRESS, g_hi)), Vec::new()),
        (pub_2, U256::ZERO, Some(build_erc20_payout_pool_code(WETH_ADDRESS, g_lo)), Vec::new()),
    ])?;

    let mk_cd = |pool: Address, tag: u8| -> Result<String, String> {
        let call = encode_call(&format!("{pool:#x}"), &[tag])?;
        let guard = encode_profit_delta_guard_v4(WETH_ADDRESS_HEX, &BigInt::from(1u8), &call)?;
        Ok(format!(
            "0x{}",
            hex::encode(build_raw_execute_calldata_bytes(&guard)?)
        ))
    };
    let cd1 = mk_cd(pub_1, 1)?;
    let cd2 = mk_cd(pub_2, 2)?;

    let leg_usdt_fwd = PropAmmLegUsage {
        pool_key: goliath_router.into(),
        token_in: WETH_ADDRESS,
        token_out: usdt,
        write_conflict_resources: vec![goliath_router.into()],
    };
    let leg_usdt_rev = PropAmmLegUsage {
        pool_key: goliath_router.into(),
        token_in: usdt,
        token_out: WETH_ADDRESS,
        write_conflict_resources: vec![goliath_router.into()],
    };
    let leg_usdc_fwd = PropAmmLegUsage {
        pool_key: goliath_router.into(),
        token_in: WETH_ADDRESS,
        token_out: usdc,
        write_conflict_resources: vec![goliath_router.into()],
    };
    let leg_usdt_vault = PropAmmLegUsage {
        pool_key: goliath_router.into(),
        token_in: WETH_ADDRESS,
        token_out: usdt,
        write_conflict_resources: vec![goliath_router.into(), "vault:shared-liq".into()],
    };
    let leg_usdc_vault = PropAmmLegUsage {
        pool_key: goliath_router.into(),
        token_in: WETH_ADDRESS,
        token_out: usdc,
        write_conflict_resources: vec![goliath_router.into(), "vault:shared-liq".into()],
    };

    let mk_pack_cand = |idx: i64, pub_res: Vec<String>, legs: Vec<PropAmmLegUsage>, gross_m: u64| {
        PackableCycleCandidate {
            cycle_index: idx,
            edge_ids: vec![format!("e-{idx}")],
            conflict_resources: pub_res,
            prop_amm_legs: legs,
            flashloan_borrow: None,
            profit_token: WETH_ADDRESS_HEX.into(),
            amount_in_weth: BigInt::from(10u64).pow(18),
            gross_profit_weth: BigInt::from(gross_m) * BigInt::from(10u64).pow(15),
            est_net_wei: BigInt::from(gross_m.saturating_sub(1)) * BigInt::from(10u64).pow(15),
            gas_used: BigInt::from(180_000u64),
            pre_refund_inner_gas_used: Some(BigInt::from(160_000u64)),
            standalone_tx_gas_measured: Some(true),
            execute_calldata_hex: cd1.clone(),
        }
    };

    // 1. Same-pair OPPOSITE direction (Goliath WETH->USDT vs USDT->WETH) MUST strictly conflict
    //    even across disjoint public pools!
    assert!(
        select_disjoint_weth_cycles(
            true,
            true,
            true,
            &[
                mk_pack_cand(0, vec![format!("{pub_1:#x}")], vec![leg_usdt_fwd.clone()], 40),
                mk_pack_cand(1, vec![format!("{pub_2:#x}")], vec![leg_usdt_rev.clone()], 30),
            ],
            Some(0),
        )
        .is_none(),
        "same-pair opposite-direction PropAMM legs MUST strictly conflict!"
    );

    // 2. Shared public pool MUST strictly conflict even across DISJOINT PropAMM pairs!
    assert!(
        select_disjoint_weth_cycles(
            true,
            true,
            true,
            &[
                mk_pack_cand(0, vec![format!("{pub_1:#x}")], vec![leg_usdt_fwd.clone()], 40),
                mk_pack_cand(1, vec![format!("{pub_1:#x}")], vec![leg_usdc_fwd.clone()], 30),
            ],
            Some(0),
        )
        .is_none(),
        "shared public pool MUST strictly conflict even across distinct Goliath pairs!"
    );

    // 3. Same-pair same-direction PropAMM exceeding MAX_SHARED_PROP_AMM_PACK (=3) MUST reject 4th!
    let sel_cap3 = select_disjoint_weth_cycles(
        true,
        true,
        true,
        &[
            mk_pack_cand(0, vec![format!("{pub_1:#x}")], vec![leg_usdt_fwd.clone()], 40),
            mk_pack_cand(1, vec![format!("{pub_2:#x}")], vec![leg_usdt_fwd.clone()], 35),
            mk_pack_cand(2, vec![format!("{pub_3:#x}")], vec![leg_usdt_fwd.clone()], 30),
            mk_pack_cand(3, vec![format!("{pub_4:#x}")], vec![leg_usdt_fwd.clone()], 25),
        ],
        Some(0),
    )
    .ok_or("expected 3-cycle cap")?;
    assert_eq!(sel_cap3.len(), MAX_SHARED_PROP_AMM_PACK);
    assert_eq!(
        sel_cap3.iter().map(|c| c.cycle_index).collect::<Vec<_>>(),
        vec![0, 1, 2],
        "4th same-pair PropAMM cycle MUST be rejected!"
    );

    // 4. Shared non-router write-conflict vault across distinct pairs MUST strictly conflict!
    assert!(
        select_disjoint_weth_cycles(
            true,
            true,
            true,
            &[
                mk_pack_cand(0, vec![format!("{pub_1:#x}")], vec![leg_usdt_vault], 40),
                mk_pack_cand(1, vec![format!("{pub_2:#x}")], vec![leg_usdc_vault], 30),
            ],
            Some(0),
        )
        .is_none(),
        "shared liquidity vault write-conflict across distinct pairs MUST strictly conflict!"
    );

    // 5. Public conflict_resource colliding with raw PropAMM router key MUST strictly conflict!
    assert!(
        select_disjoint_weth_cycles(
            true,
            true,
            true,
            &[
                mk_pack_cand(0, vec![format!("{pub_1:#x}")], vec![leg_usdt_fwd.clone()], 40),
                mk_pack_cand(1, vec![goliath_router.into()], Vec::new(), 30),
            ],
            Some(0),
        )
        .is_none(),
        "public conflict_resource matching raw PropAMM router key MUST strictly conflict!"
    );

    // 6. End-to-end SettlementAndPacker on real BotVM v5 REVM: given primary Goliath:WETH->USDT +
    //    pub_1 alongside opposite-dir Goliath:USDT->WETH + pub_2 AND cross-pair shared-public
    //    Goliath:WETH->USDC + pub_1, NO pack is attempted and SingleCycle(0) wins cleanly!
    let ctx = default_settlement_ctx(
        SYNTH_PARENT_HASH,
        default_synth_target_env(base_fee),
        u128::from(base_fee),
        vec![WireMdbxAccountOverride {
            address: TITAN_COINBASE,
            balance: Some(U256::from(10_000_000_000_000_000_000u128)),
            nonce: Some(1),
            inline_code: None,
            code_bundle_id: None,
            state_clear: false,
            state_diff: Vec::new(),
        }],
        None,
        clock.now_unix_ms(),
    );
    let packer = SettlementAndPacker::new(SettlementConfig {
        bribe_bps: 9_900,
        min_net_profit_wei: min_net,
        multi_cycle_packing_enabled: true,
        require_revm_verification_for_packed: true,
        verify_final_sweep_on_revm: true,
        ..SettlementConfig::default()
    });
    let mk_settle = |idx: u32, pub_pool: Address, leg: PropAmmLegUsage, gross: U256, cd: String| {
        SettlementCandidateInput {
            cycle_index: idx,
            edge_ids: vec![format!("e-{idx}")],
            profit_token: WETH_ADDRESS,
            amount_in_raw: U256::from(1_000_000_000_000_000_000u128),
            gross_profit_weth: gross,
            simulated_profit_weth: Some(gross),
            raw_swap_gas_used: 90_000,
            pre_refund_inner_gas_used: Some(70_000),
            standalone_tx_gas_measured: true,
            pre_weth_balance: Some(U256::from(1_000_000_000_000_000u64)),
            pre_balance_slot: Some(weth_balance_slot(BOTVM_EXECUTOR)),
            execute_calldata_hex: cd,
            conflict_resources: vec![format!("{pub_pool:#x}")],
            prop_amm_legs: vec![leg],
            flashloan_borrow: None,
            dependencies: WaveDependencyVersions::default(),
        }
    };
    let out = packer.settle_and_pack_wave(
        Some(revm.as_ref()),
        &ctx,
        &[
            mk_settle(0, pub_1, leg_usdt_fwd, g_hi, cd1.clone()),
            mk_settle(1, pub_2, leg_usdt_rev, g_lo, cd2),
            mk_settle(2, pub_1, leg_usdc_fwd, g_lo, cd1),
        ],
        &clock,
    )?;
    assert!(!out.packed_attempted, "conflicting candidates MUST NOT be packed");
    let win = out.winner.ok_or("expected SingleCycle(0) fallback")?;
    assert_eq!(win.kind, WaveSettlementWinnerKind::SingleCycle);
    assert_eq!(win.selected_cycle_indices, vec![0]);

    Ok(())
}
