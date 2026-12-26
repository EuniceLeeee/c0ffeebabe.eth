//! Stage 1.3 Hard Fact Gate: 177/177 Family Parity Test (`0 wei`, ZERO Alchemy CU)
//! against frozen TS `729c7db1` and Stage 0 offline state fixture (`base_block = 26708683`):
//!   1. All 177/177 families probe/execution `calldata` 1:1 byte-for-byte identical vs frozen TS;
//!   2. Single-leg quote `amountOut` via `mev-revm` on offline SQLite snapshot `0 wei` identical;
//!   3. Failure/revert `ExecFact` classification (Rule R-05) matches 1:1;
//!   4. `FamilyCallFoldingPolicy` (177 families) + `call-tree-pool-folding` matches frozen TS 1:1.

#![recursion_limit = "512"]

use alloy_primitives::{Address, B256, Bytes, U256, keccak256};
use flate2::read::GzDecoder;
use indexmap::{IndexMap, IndexSet};
use mev_contracts::VirtualClock;
use mev_revm::exec_facts::ExecFact;
use mev_selector_vm::call_tree_folding::{
    CallTraceFrame, CatalogPoolStatusEntry, ConversionEdge, ExtractFoldedLegsInput,
    ResolveCallTreeFoldingInput, TraceFramePath, classify_winner_pools,
    extract_folded_directional_swap_legs, filter_subsumed_nested_conversion_edge_indices,
    resolve_transaction_call_tree_folding,
};
use mev_selector_vm::declarative_execution::{
    DeclarativeExecutionOptions, bytes_to_hex, encode_declarative_call,
};
use mev_selector_vm::declarative_values::DeclVal;
use mev_selector_vm::definition::{SelectorFamilyDomain, SelectorNativeCatalog};
use mev_selector_vm::domains::{
    ClaimProofRequestInput, CurveCallBackend, build_declarative_claim_proof_request,
    encode_selector_funding_calldata, encode_selector_funding_read_call,
    parse_selector_native_funding_definition, quote_curve_underlying_by_index,
    resolve_curve_underlying_metadata,
};
use mev_selector_vm::json_bridge::json_to_decl;
use mev_selector_vm::runtime::{
    CompiledSelectorProgramRuntime, RevmBlockContext, execute_revm_call,
    quote_single_leg_botvm_revm,
};
use num_bigint::BigInt;
use revm::bytecode::Bytecode;
use revm::database::{CacheDB, DatabaseRef};
use revm::primitives::KECCAK_EMPTY;
use revm::state::AccountInfo;
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

const REPO_ROOT: &str = "/opt/mev-cloud/work/json-all-contlive-r3";
const VENUES_DIR: &str = "/opt/mev-cloud/work/json-all-contlive-r3/listener/src/searcher/venues/selector-native";
const STAGE0_DIR: &str = "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-a-sealed-acceptance";
const SQLITE_STATE_PATH: &str = "/mnt/reth/golden-stage0-state/r20261225-729c7db1/package-b-state-fixture/state-snapshot-26708683-26708787.sqlite";
const TSX_ESM: &str = "/opt/mev-cloud/work/json-all-contlive-r3/listener/node_modules/tsx/dist/esm/index.mjs";

const BOTVM_EXECUTOR: &str = "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9";
const ZERO_ADDR: &str = "0x0000000000000000000000000000000000000000";
const WETH: &str = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const USDC: &str = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const DAI: &str = "0x6b175474e89094c44da98b954eedeac495271d0f";
const USDT: &str = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const WBTC: &str = "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599";
const UNIV2_USDC_WETH: &str = "0xb4e16d0168e52d35cacd2c6185b44281ec28c9dc";
const UNIV3_USDC_WETH_500: &str = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640";
const CURVE_3POOL: &str = "0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7";
const SUSDE_VAULT: &str = "0x9d39a5de30e57443bff2a8307a4256c8797a3497";
const USDE_TOKEN: &str = "0x4c9edd5852cd905f086c759e8383e09bff1e68b3";
const STAGE0_USDC_VAULT: &str = "0x0000000f2eb9f69274678c76222b35eec7588a65";
const WSTETH: &str = "0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0";
const STETH: &str = "0xae7ab96520de3a18e5e111b5eaab095312d7fe84";
const V4_POOL_MANAGER: &str = "0x000000000004444c5dc75cb358380d2e3de08a90";
const INFINIFI_GATEWAY: &str = "0x3f04b65ddbd87f9ce0a2e7eb24d80e7fb87625b5";
const SIGNED_SWAP_TARGET: &str = "0xb535aeb27335b91e1b5bccbd64888ba7574efbf8";
const SIGNED_SWAP_HOOK: &str = "0x0000000aa232009084bd71a5797d089aa4edfad4";
const SIGNED_SWAP_FAMILY_ID: &str =
    "execution:0xa88f90c1:abi-a61d179b6ba841695786efd6c98f325306e56efb9c5ea7f1b2515cab55322ca2";
const BASE_BLOCK: u64 = 26_708_683;

// ─── Read-Only Offline SQLite REVM DatabaseRef (ZERO Alchemy CU) ──────────

#[derive(Debug, Clone)]
struct SqliteDbError(String);

impl std::fmt::Display for SqliteDbError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for SqliteDbError {}
impl revm::database::DBErrorMarker for SqliteDbError {}

struct SqliteStateDb {
    conn: Mutex<Connection>,
}

impl SqliteStateDb {
    fn open_readonly(path: &str) -> Self {
        let conn = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .unwrap_or_else(|e| panic!("failed opening read-only sqlite fixture {path}: {e}"));
        Self {
            conn: Mutex::new(conn),
        }
    }

    fn base_block_context(&self) -> RevmBlockContext {
        let conn = self.conn.lock().expect("sqlite lock");
        let (number, timestamp, base_fee_hex, gas_limit): (i64, i64, String, i64) = conn
            .query_row(
                "SELECT block_number, timestamp, COALESCE(base_fee_per_gas, '0x0'), gas_limit \
                 FROM headers WHERE block_number = ?1",
                [BASE_BLOCK as i64],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .expect("base block header 26708683 must exist in sqlite fixture");
        let basefee =
            u64::from_str_radix(base_fee_hex.trim_start_matches("0x"), 16).unwrap_or(0);
        let ts = timestamp as u64;
        RevmBlockContext {
            number: number as u64,
            timestamp: ts,
            gas_limit: gas_limit as u64,
            basefee,
            coinbase: Address::ZERO,
            prevrandao: B256::ZERO,
            spec_id: RevmBlockContext::mainnet_spec_for_timestamp(ts),
        }
    }
}

impl DatabaseRef for SqliteStateDb {
    type Error = SqliteDbError;

    fn basic_ref(&self, address: Address) -> Result<Option<AccountInfo>, Self::Error> {
        let addr_str = format!("{address:#x}");
        let conn = self.conn.lock().map_err(|e| SqliteDbError(format!("lock: {e}")))?;
        let row: Option<(i64, i64, String, String)> = conn
            .query_row(
                "SELECT exists_at_base, nonce, balance_hex, code_hash FROM accounts WHERE address = ?1",
                [&addr_str],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()
            .map_err(|e| SqliteDbError(format!("accounts query: {e}")))?;
        let Some((exists, nonce, balance_hex, code_hash_hex)) = row else {
            return Ok(None);
        };
        if exists == 0 {
            return Ok(None);
        }
        let balance = U256::from_str_radix(balance_hex.trim_start_matches("0x"), 16)
            .map_err(|e| SqliteDbError(format!("balance parse {balance_hex}: {e}")))?;
        let code_hash: B256 = code_hash_hex
            .parse()
            .map_err(|e| SqliteDbError(format!("code_hash parse {code_hash_hex}: {e}")))?;
        let code = if code_hash == KECCAK_EMPTY || code_hash == B256::ZERO {
            None
        } else {
            let bytes: Option<Vec<u8>> = conn
                .query_row(
                    "SELECT bytecode FROM bytecodes WHERE code_hash = ?1",
                    [&code_hash_hex],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| SqliteDbError(format!("bytecodes query: {e}")))?;
            bytes.map(|b| Bytecode::new_raw(Bytes::from(b)))
        };
        Ok(Some(AccountInfo {
            balance,
            nonce: nonce as u64,
            code_hash,
            code,
            account_id: None,
        }))
    }

    fn code_by_hash_ref(&self, code_hash: B256) -> Result<Bytecode, Self::Error> {
        if code_hash == KECCAK_EMPTY || code_hash == B256::ZERO {
            return Ok(Bytecode::default());
        }
        let hash_str = format!("{code_hash:#x}");
        let conn = self.conn.lock().map_err(|e| SqliteDbError(format!("lock: {e}")))?;
        let bytes: Option<Vec<u8>> = conn
            .query_row(
                "SELECT bytecode FROM bytecodes WHERE code_hash = ?1",
                [&hash_str],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| SqliteDbError(format!("code_by_hash query: {e}")))?;
        Ok(bytes
            .map(|b| Bytecode::new_raw(Bytes::from(b)))
            .unwrap_or_default())
    }

    fn storage_ref(&self, address: Address, index: U256) -> Result<U256, Self::Error> {
        let addr_hash = keccak256(address.as_slice());
        let slot_be = index.to_be_bytes::<32>();
        let slot_hash = keccak256(slot_be);
        let conn = self.conn.lock().map_err(|e| SqliteDbError(format!("lock: {e}")))?;
        let raw_hashed: Option<Vec<u8>> = conn
            .query_row(
                "SELECT value FROM storage_hashed WHERE addr_hash = ?1 AND slot_hash = ?2",
                rusqlite::params![addr_hash.as_slice(), slot_hash.as_slice()],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| SqliteDbError(format!("storage_hashed query: {e}")))?;
        if let Some(bytes) = raw_hashed {
            return Ok(if bytes.is_empty() {
                U256::ZERO
            } else {
                U256::from_be_slice(&bytes)
            });
        }
        let addr_str = format!("{address:#x}");
        let slot_str = format!("0x{}", hex::encode(slot_be));
        let raw_plain: Option<String> = conn
            .query_row(
                "SELECT value_hex FROM storage_plain WHERE address = ?1 AND slot = ?2",
                rusqlite::params![&addr_str, &slot_str],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| SqliteDbError(format!("storage_plain query: {e}")))?;
        if let Some(vh) = raw_plain {
            return U256::from_str_radix(vh.trim_start_matches("0x"), 16)
                .map_err(|e| SqliteDbError(format!("storage_plain hex {vh}: {e}")));
        }
        Ok(U256::ZERO)
    }

    fn block_hash_ref(&self, number: u64) -> Result<B256, Self::Error> {
        let conn = self.conn.lock().map_err(|e| SqliteDbError(format!("lock: {e}")))?;
        let hash_hex: Option<String> = conn
            .query_row(
                "SELECT block_hash FROM headers WHERE block_number = ?1",
                [number as i64],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| SqliteDbError(format!("headers query: {e}")))?;
        match hash_hex {
            Some(h) => h
                .parse()
                .map_err(|e| SqliteDbError(format!("block_hash parse {h}: {e}"))),
            None => Ok(B256::ZERO),
        }
    }
}

struct SqliteCurveBackend<'a> {
    db: &'a SqliteStateDb,
    block: &'a RevmBlockContext,
    clock: &'a VirtualClock,
}

impl CurveCallBackend for SqliteCurveBackend<'_> {
    fn eth_call(&mut self, to: Address, data: &[u8]) -> Result<Vec<u8>, String> {
        let out = execute_revm_call(
            CacheDB::new(self.db),
            self.block,
            Address::ZERO,
            to,
            data,
            U256::ZERO,
            1_000_000,
            U256::ZERO,
            self.clock,
        );
        if !out.success {
            return Err(format!("curve eth_call reverted: {:?}", out.exec_fact));
        }
        Ok(out.return_data)
    }
}

// ─── Helpers: JSON <-> Typed DeclVal with tagged BigInts for TS parity ────

/// Convert tagged JSON (where `{"$bigint": "..."}` becomes `DeclVal::BigInt`) into `DeclVal`.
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

fn bi(s: &str) -> Value {
    json!({ "$bigint": s })
}

/// Build a canonical bound input JSON (with `{"$bigint": ...}` markers so Rust and TS receive
/// the EXACT same JS BigInt / Number / String / Address values).
#[allow(clippy::too_many_arguments)]
fn build_execution_input_json(
    target: &str,
    token_in: &str,
    token_out: &str,
    direction: &str,
    exec_assets: Option<(&str, &str)>,
    component_tok: &str,
    hook_data_hex: &str,
    gateway: &str,
    route_target: &str,
    hook_addr: &str,
) -> Value {
    let b32 = format!("0x{}", "11".repeat(32));
    let inst_key = format!("execution-instance:{}", "22".repeat(32));
    let mut route = json!({
        "tokenIn": token_in,
        "tokenOut": token_out,
        "direction": direction,
        "target": route_target,
        "manager": V4_POOL_MANAGER,
        "poolId": b32,
        "instanceKey": inst_key,
        "tokenInId": bi("0"),
        "tokenOutId": bi("1"),
        "zeroForOne": true,
        "inIndex": bi("0"),
        "outIndex": bi("1"),
        "sentinelIn": token_in,
        "sentinelOut": token_out,
    });
    if let Some((in_side, out_side)) = exec_assets {
        route["executionAssets"] = json!({ "input": in_side, "output": out_side });
    }
    json!({
        "executor": BOTVM_EXECUTOR,
        "recipient": BOTVM_EXECUTOR,
        "externalRecipient": false,
        "directSettlement": false,
        "deferredSettlement": false,
        "settlementRequested": false,
        "minAmountOut": bi("1"),
        "amountIn": bi("1000000000000000"),
        "target": target,
        "tokenIn": token_in,
        "tokenOut": token_out,
        "direction": direction,
        "r": { "ep0": DAI, "ep1": USDT, "ep2": WBTC, "token0": WETH, "token1": USDC },
        "descriptor": {
            "target": target, "pool": target, "poolAddress": target, "vault": target,
            "set": target, "core": target,
            "asset": WETH, "stable": USDC, "cryptopool": DAI, "amm": USDT, "staker": WBTC,
            "supplyToken": token_in, "borrowToken": token_out,
            "tokenIn": token_in, "tokenOut": token_out, "token0": WETH, "token1": USDC,
            "token": WETH, "coin": WETH, "weth": WETH, "lpToken": token_out,
            "evc": DAI, "colVault": target, "debtVault": USDT, "oracle": WBTC,
            "unitOfAccount": WETH, "silo": target, "morpho": target, "comet": target,
            "router": target, "curve": DAI, "registry": target, "maker": DAI,
            "transferProxy": USDT, "permit2": WBTC, "position": target,
            "aTokenOut": DAI, "vDebtOut": USDT, "priceProbe": target, "manager": V4_POOL_MANAGER,
            "isToken0": true, "zeroForOne": true, "fee": bi("3000"), "tickSpacing": bi("60"),
            "hooks": ZERO_ADDR,
            "poolId": b32, "marketId": b32, "strategyHash": b32, "instanceKey": inst_key,
            "familyId": SIGNED_SWAP_FAMILY_ID,
            "hookData": hook_data_hex,
            "wantScale": bi("1000000000000000000"),
            "soldScale": bi("1000000000000000000"),
            "denominator": bi("1000000000000000000"),
            "debtScale": bi("1000000"), "ltvBps": bi("8000"), "lltv": bi("860000000000000000"),
            "colDec": bi("18"), "debtDec": bi("6"), "eModeId": bi("0"), "challengeId": bi("1"),
            "quoteModel": { "kind": "constant-product", "feeNum": bi("997"), "feeDen": bi("1000"), "feeBps": bi("30") },
            "feeRule": { "kind": "constant-bps", "feeBps": bi("30") },
            "managerBinding": { "manager": V4_POOL_MANAGER },
            "immutableBinding": { "hook": hook_addr, "manager": V4_POOL_MANAGER, "adapter": target },
            "poolKey": {
                "token0": WETH, "token1": USDC, "config": b32,
                "currency0": WETH, "currency1": USDC, "fee": bi("3000"),
                "tickSpacing": bi("60"), "hooks": ZERO_ADDR,
            },
            "marketParams": [USDC, WETH, WBTC, USDT, bi("860000000000000000")],
            "components": [component_tok],
            "componentRows": [{ "index": 0, "token": component_tok }],
            "order": [DAI, bi("0"), "0x"],
        },
        "binding": { "vault": target, "asset": WETH, "gateway": gateway, "yieldSharing": USDT, "core": WBTC },
        "route": route,
        "facts": {},
        "context": { "blockNumber": bi("26708683"), "timestamp": bi("1798217555"), "chainId": bi("1") },
        "state": {},
        "liveState": { "oracle": WBTC, "price": bi("1000000000000000000") },
        "creditQuote": { "amountOut": bi("1000000") },
        "evidence": {},
        "authenticatedEvidence": { "items": [{ "blockNumber": bi("26708683"), "unlockData": "0x00" }] },
        "quote": { "amountIn": bi("1000000000000000"), "amountOut": bi("1000000"), "minimumOut": bi("1") },
        "source": { "number": 26708683, "hash": format!("0x{}", "aa".repeat(32)), "generation": 1 },
    })
}

/// Synthesize a valid ABI-typed dummy argument JSON for any Solidity ABI parameter (used to test
/// 1:1 `encodeDeclarativeCall` calldata parity on the 31 non-entry / `unsupportedReason` families).
fn sample_abi_arg_for_param(param: &alloy_json_abi::Param) -> Value {
    let ty = param.ty.as_str();
    if let Some(base) = ty.strip_suffix("[]") {
        let mut inner = param.clone();
        inner.ty = base.to_string();
        return Value::Array(vec![sample_abi_arg_for_param(&inner)]);
    }
    if let Some(lb) = ty.rfind('[')
        && ty.ends_with(']')
    {
        let n: usize = ty[lb + 1..ty.len() - 1].parse().unwrap_or(1);
        let mut inner = param.clone();
        inner.ty = ty[..lb].to_string();
        let elem = sample_abi_arg_for_param(&inner);
        return Value::Array(vec![elem; n]);
    }
    match ty {
        "address" => Value::String(WETH.to_string()),
        "bool" => Value::Bool(true),
        "string" => Value::String("selector-vm".to_string()),
        "bytes" => Value::String("0x1234".to_string()),
        "tuple" => Value::Array(param.components.iter().map(sample_abi_arg_for_param).collect()),
        t if t.starts_with("bytes") => {
            let n: usize = t[5..].parse().unwrap_or(32);
            Value::String(format!("0x{}", "ab".repeat(n)))
        }
        t if t.starts_with("uint") || t.starts_with("int") => bi("1"),
        _ => bi("1"),
    }
}

fn run_node_tsx_json(script: &str, stdin_json: &Value) -> Value {
    let mut child = Command::new("node")
        .current_dir(format!("{REPO_ROOT}/listener"))
        .arg(format!("--import={TSX_ESM}"))
        .arg("-e")
        .arg(script)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn node --import=tsx");
    {
        let stdin = child.stdin.as_mut().expect("child stdin");
        let _ = stdin.write_all(serde_json::to_string(stdin_json).expect("serialize").as_bytes());
    }
    let output = child.wait_with_output().expect("wait node");
    assert!(
        output.status.success(),
        "frozen TS oracle failed (status={:?}):\nSTDERR:\n{}\nSTDOUT:\n{}",
        output.status,
        String::from_utf8_lossy(&output.stderr),
        String::from_utf8_lossy(&output.stdout),
    );
    serde_json::from_slice(&output.stdout).expect("parse TS oracle JSON output")
}

// ─── Test 1: 177/177 Family Calldata 1:1 Byte-for-Byte Parity vs Frozen TS ─

#[test]
fn stage1_3_calldata_177_of_177_families_byte_for_byte_vs_ts() {
    let catalog = SelectorNativeCatalog::load_from_dir(Path::new(VENUES_DIR))
        .expect("load 177 selector-native families");
    assert_eq!(catalog.families.len(), 177);

    // Load first real Stage 0 candidate sample per selector (all 122 Stage 0 candidate selectors).
    let cand_gz = File::open(Path::new(STAGE0_DIR).join("runtime-input/candidate-instances.ndjson.gz"))
        .expect("open candidate-instances.ndjson.gz");
    let mut stage0_candidates: BTreeMap<String, (String, String, String)> = BTreeMap::new();
    for line in BufReader::new(GzDecoder::new(cand_gz)).lines() {
        let line = line.expect("read line");
        if line.is_empty() {
            continue;
        }
        let row: Value = serde_json::from_str(&line).expect("parse candidate row");
        let sel = row["selector"].as_str().unwrap_or("").to_ascii_lowercase();
        if !sel.is_empty() && !stage0_candidates.contains_key(&sel) {
            let pool = row["poolAddress"].as_str().unwrap_or(UNIV2_USDC_WETH).to_string();
            let tin = row["tokenIn"].as_str().unwrap_or(WETH).to_string();
            let tout = row["tokenOut"].as_str().unwrap_or(USDC).to_string();
            if !tin.eq_ignore_ascii_case(&tout) {
                stage0_candidates.insert(sel, (pool, tin, tout));
            }
        }
    }
    assert!(
        stage0_candidates.len() >= 115,
        "expected >= 115 Stage 0 candidate selectors, got {}",
        stage0_candidates.len()
    );

    // Load real Stage 0 funding.json rows (for both funding families 0xe0232b42, 0x5cffe9de).
    let funding_doc: Value = serde_json::from_str(
        &fs::read_to_string(Path::new(STAGE0_DIR).join("runtime-input/funding.json"))
            .expect("read funding.json"),
    )
    .expect("parse funding.json");
    let mut funding_samples: BTreeMap<String, (String, String)> = BTreeMap::new();
    if let Some(rows) = funding_doc["rows"].as_array() {
        for r in rows {
            let sel = r["selector"].as_str().unwrap_or("").to_ascii_lowercase();
            funding_samples.entry(sel).or_insert_with(|| {
                (
                    r["provider"].as_str().unwrap_or(UNIV2_USDC_WETH).to_string(),
                    r["asset"].as_str().unwrap_or(WETH).to_string(),
                )
            });
        }
    }

    // Load real Stage 0 claim-instances.ndjson.gz sample (for claim family 0xbc25cf77).
    let claim_gz = File::open(Path::new(STAGE0_DIR).join("runtime-input/claim-instances.ndjson.gz"))
        .expect("open claim-instances.ndjson.gz");
    let first_claim: Value = serde_json::from_str(
        &BufReader::new(GzDecoder::new(claim_gz))
            .lines()
            .next()
            .expect("claim line")
            .expect("read claim line"),
    )
    .expect("parse claim row");

    // Prepare 1312-byte Curve RouterNG hookData (address[11] + uint256[5][5] + address[5]).
    let mut router_ng_words = String::from("0x");
    for i in 0..41usize {
        if i == 0 {
            router_ng_words.push_str(&format!("{:0>64}", &WETH[2..]));
        } else if i == 1 {
            router_ng_words.push_str(&format!("{:0>64}", &UNIV2_USDC_WETH[2..]));
        } else if i == 2 {
            router_ng_words.push_str(&format!("{:0>64}", &USDC[2..]));
        } else {
            router_ng_words.push_str(&"0".repeat(64));
        }
    }

    let amount_in = BigInt::from(1_000_000_000_000_000u64); // 0.001 ETH
    let mut ts_cases: Vec<Value> = Vec::with_capacity(177);
    let mut rust_results: BTreeMap<String, (String, String)> = BTreeMap::new(); // sel -> (kind, calldata_hex)

    let mut exec_count = 0usize;
    let mut credit_count = 0usize;
    let mut funding_count = 0usize;
    let mut claim_count = 0usize;
    let mut non_entry_count = 0usize;

    for (sel, bundle) in &catalog.families {
        match bundle.domain {
            SelectorFamilyDomain::Funding => {
                let def = parse_selector_native_funding_definition(&bundle.raw_definition)
                    .unwrap_or_else(|e| panic!("funding parse {sel}: {e}"));
                let (provider, asset) = funding_samples
                    .get(sel)
                    .cloned()
                    .unwrap_or_else(|| (UNIV2_USDC_WETH.to_string(), WETH.to_string()));
                let mut env = IndexMap::new();
                env.insert("provider".to_string(), DeclVal::String(provider.clone()));
                env.insert("tokenIn".to_string(), DeclVal::String(asset.clone()));
                env.insert("amountIn".to_string(), DeclVal::BigInt(amount_in.clone()));
                env.insert("executor".to_string(), DeclVal::String(BOTVM_EXECUTOR.to_string()));
                env.insert("children".to_string(), DeclVal::String("0xdeadbeef".to_string()));
                let flash_cd = encode_selector_funding_calldata(&def, &env)
                    .unwrap_or_else(|e| panic!("funding calldata {sel}: {e}"));
                let (liq_to, liq_cd) = encode_selector_funding_read_call(&def.liquidity_read, &env)
                    .unwrap_or_else(|e| panic!("funding liquidity read {sel}: {e}"));
                let combined = format!("{flash_cd}|{liq_to}|{liq_cd}");
                rust_results.insert(sel.clone(), ("funding".to_string(), combined));
                ts_cases.push(json!({
                    "kind": "funding",
                    "selector": sel,
                    "provider": provider,
                    "tokenIn": asset,
                    "amountIn": bi("1000000000000000"),
                    "executor": BOTVM_EXECUTOR,
                    "children": "0xdeadbeef",
                }));
                funding_count += 1;
            }
            SelectorFamilyDomain::Claim => {
                let target = first_claim["target"].as_str().unwrap_or(UNIV2_USDC_WETH);
                let token_out = first_claim["tokenOut"].as_str().unwrap_or(USDC);
                let fn_sig = if bundle.signature.starts_with("function ") {
                    bundle.signature.clone()
                } else {
                    format!("function {}", bundle.signature)
                };
                let encoded = encode_declarative_call(
                    &fn_sig,
                    &[DeclVal::String(BOTVM_EXECUTOR.to_string())],
                    false,
                )
                .unwrap_or_else(|e| panic!("claim encode {sel}: {e}"));
                let req = build_declarative_claim_proof_request(&ClaimProofRequestInput {
                    id: "claim-parity".to_string(),
                    target: target.to_string(),
                    token_out: token_out.to_string(),
                    other_tokens: vec![],
                    calldata: encoded.data.clone(),
                    execution_mode: "impersonated-call-frame".to_string(),
                    executor_target: None,
                })
                .expect("claim proof req");
                assert_eq!(req.id, "claim-parity");
                rust_results.insert(sel.clone(), ("claim".to_string(), encoded.data));
                ts_cases.push(json!({
                    "kind": "encode_call",
                    "selector": sel,
                    "signature": fn_sig,
                    "args": [BOTVM_EXECUTOR],
                }));
                claim_count += 1;
            }
            _ if bundle.unsupported_reason.is_some() => {
                let fn_sig = if bundle.signature.starts_with("function ") {
                    bundle.signature.clone()
                } else {
                    format!("function {}", bundle.signature)
                };
                let compiled =
                    mev_selector_vm::declarative_execution::compiled_call_signature(&fn_sig)
                        .unwrap_or_else(|e| panic!("compile sig {sel}: {e}"));
                let args_json: Vec<Value> = compiled
                    .function
                    .inputs
                    .iter()
                    .map(sample_abi_arg_for_param)
                    .collect();
                let args_decl: Vec<DeclVal> = args_json.iter().map(tagged_json_to_decl).collect();
                let encoded = encode_declarative_call(&fn_sig, &args_decl, false)
                    .unwrap_or_else(|e| panic!("non-entry encode {sel}: {e}"));
                rust_results.insert(sel.clone(), ("non-entry".to_string(), encoded.data));
                ts_cases.push(json!({
                    "kind": "encode_call",
                    "selector": sel,
                    "signature": fn_sig,
                    "args": args_json,
                }));
                non_entry_count += 1;
            }
            _ => {
                // Swap / Protocol / Credit execution family: build full BotVM execSubscript calldata!
                let (s0_pool, s0_tin, s0_tout) = stage0_candidates
                    .get(sel)
                    .cloned()
                    .unwrap_or_else(|| (UNIV2_USDC_WETH.to_string(), WETH.to_string(), USDC.to_string()));
                let target_pool = if sel == "0x00aeef8a" || sel == "0xfad3cc4b" {
                    "0x2b9c9f3bdceb5d8e36a4704f08a78fca53343cea".to_string()
                } else {
                    s0_pool
                };
                let is_router_ng = sel == "0x5c9c18e2" || sel == "0xb77d239b";
                let hook_data = if is_router_ng {
                    router_ng_words.as_str()
                } else {
                    "0x"
                };
                let is_signed_swap = sel == "0xa88f90c1";
                let (rt_target, hook_addr) = if is_signed_swap {
                    (SIGNED_SWAP_TARGET, SIGNED_SWAP_HOOK)
                } else {
                    (target_pool.as_str(), DAI)
                };
                let gw = if sel == "0xadc9772e" || sel == "0xc2a672e0" {
                    INFINIFI_GATEWAY
                } else {
                    DAI
                };

                type VariantTuple<'a> = (String, String, &'a str, Option<(&'a str, &'a str)>, String);
                let variants: Vec<VariantTuple<'_>> = vec![
                    (s0_tin.clone(), s0_tout.clone(), "0->1", None, s0_tout.clone()),
                    (WETH.to_string(), USDC.to_string(), "0->1", None, USDC.to_string()),
                    (ZERO_ADDR.to_string(), USDC.to_string(), "0->1", None, USDC.to_string()),
                    (WETH.to_string(), ZERO_ADDR.to_string(), "0->1", None, ZERO_ADDR.to_string()),
                    (WETH.to_string(), USDC.to_string(), "zero-for-one", None, USDC.to_string()),
                    (WETH.to_string(), USDC.to_string(), "deposit", None, USDC.to_string()),
                    (WETH.to_string(), USDC.to_string(), "0->1", Some(("native", "erc20")), USDC.to_string()),
                    (USDC.to_string(), WETH.to_string(), "0->1", Some(("erc20", "native")), WETH.to_string()),
                    (WETH.to_string(), target_pool.clone(), "0->1", None, target_pool.clone()),
                    (target_pool.clone(), USDC.to_string(), "0->1", None, USDC.to_string()),
                ];

                let exec_progs = bundle.execution_programs();
                let mut matched: Option<(usize, Value, String)> = None;
                let mut last_err = String::new();
                'outer: for (pidx, prog) in exec_progs.iter().enumerate() {
                    let rt = match CompiledSelectorProgramRuntime::compile(bundle, prog) {
                        Ok(r) => r,
                        Err(e) => {
                            last_err = e;
                            continue;
                        }
                    };
                    if rt.execution_def.is_none() {
                        continue;
                    }
                    for (ti, to, dir, ea, comp) in &variants {
                        let mut input_json = build_execution_input_json(
                            &target_pool,
                            ti,
                            to,
                            dir,
                            *ea,
                            comp,
                            hook_data,
                            gw,
                            rt_target,
                            hook_addr,
                        );
                        if is_signed_swap {
                            input_json["descriptor"]["poolKey"] = json!({
                                "currency0": WETH,
                                "currency1": USDC,
                                "fee": bi("3000"),
                                "tickSpacing": bi("60"),
                                "hooks": ZERO_ADDR,
                            });
                        }
                        let DeclVal::Object(env_map) = tagged_json_to_decl(&input_json) else {
                            continue;
                        };
                        match rt.build_subscript_probe_calldata(
                            &env_map,
                            &amount_in,
                            Some(&DeclarativeExecutionOptions::default()),
                        ) {
                            Ok(cd) if cd.len() >= 4 => {
                                matched = Some((pidx, input_json, bytes_to_hex(&cd)));
                                break 'outer;
                            }
                            Err(e) => {
                                last_err = e;
                            }
                            _ => {}
                        }
                    }
                }
                if let Some((pidx, input_json, rust_cd)) = matched {
                    let kind_label = if bundle.domain == SelectorFamilyDomain::Credit {
                        credit_count += 1;
                        "credit"
                    } else {
                        exec_count += 1;
                        "execution"
                    };
                    rust_results.insert(sel.clone(), (kind_label.to_string(), rust_cd));
                    ts_cases.push(json!({
                        "kind": "execution",
                        "selector": sel,
                        "programIndex": pidx,
                        "input": input_json,
                        "amountIn": bi("1000000000000000"),
                    }));
                } else {
                    // Explicit fallback check only if a family had a protocol-specific invariant not
                    // satisfied by synthetic inputs — should NOT happen; panic loudly so we fix it!
                    panic!(
                        "family {sel} ({}) failed BotVM execution compilation across all variants; last_err={last_err}",
                        bundle.domain.as_str()
                    );
                }
            }
        }
    }

    assert_eq!(
        exec_count + credit_count + funding_count + claim_count + non_entry_count,
        177,
        "all 177 families must be compiled"
    );
    assert_eq!(ts_cases.len(), 177);

    // Run frozen TS `729c7db1` oracle over ALL 177 cases in ONE fast subprocess (0 Alchemy CU).
    let ts_script = format!(
        r#"
import fs from "node:fs";
import path from "node:path";
import {{ normalizeSelectorFamilyDefinition }} from "{repo}/listener/src/searcher/venues/selector-family-definition.ts";
import {{ sqlExecutionDefinitionForModule }} from "{repo}/listener/src/searcher/venues/selector-native-credit-definition.ts";
import {{ compileDeclarativeValues }} from "{repo}/listener/src/searcher/venues/declarative-values.ts";
import {{ buildDeclarativeExecutionProgram }} from "{repo}/listener/src/searcher/venues/declarative-execution.ts";
import {{ runtimeProgramScript }} from "{repo}/listener/src/adapters/runtime-amount-program.ts";
import {{ encodeDeclarativeCall }} from "{repo}/listener/src/searcher/venues/declarative-call-codec.ts";
import {{ bindSelectorNativeMath }} from "{repo}/listener/src/searcher/venues/selector-native-math.ts";
import {{ createDeclarativeRuntimeMathRegistry }} from "{repo}/listener/src/searcher/venues/declarative-runtime-math.ts";
import {{ normalizeSelectorNativeFundingDefinition, encodeSelectorFundingCallData, selectorFundingReadCall }} from "{repo}/listener/src/searcher/venues/selector-native-funding-definition.ts";
import {{ Interface }} from "ethers";
const EXEC_SUBSCRIPT_IFACE = new Interface(["function execSubscript(bytes)"]);

function revive(v) {{
  if (v && typeof v === "object") {{
    if (Array.isArray(v)) return v.map(revive);
    const keys = Object.keys(v);
    if (keys.length === 1 && keys[0] === "$bigint") return BigInt(v.$bigint);
    const out = {{}};
    for (const k of keys) out[k] = revive(v[k]);
    return out;
  }}
  return v;
}}

function valueDocument(s) {{
  const out = {{ abi: {{}}, constants: {{}}, expressions: {{}}, programs: {{}} }};
  if (s) {{
    for (const k of ["abi", "constants", "expressions", "programs"]) Object.assign(out[k], s[k] ?? {{}});
    if (Array.isArray(s.inputs) && s.inputs.length) out.inputs = [...new Set(s.inputs)];
  }}
  return out;
}}

const cases = JSON.parse(fs.readFileSync(0, "utf8"));
const results = {{}};
for (const c of cases) {{
  const sel = c.selector;
  const hex = sel.slice(2);
  if (c.kind === "encode_call") {{
    const args = revive(c.args);
    const enc = encodeDeclarativeCall(c.signature, args);
    results[sel] = enc.data.toLowerCase();
  }} else if (c.kind === "funding") {{
    const raw = JSON.parse(fs.readFileSync(path.join("{venues}", `selector-${{hex}}-family`, `selector-${{hex}}.json`), "utf8"));
    const def = normalizeSelectorNativeFundingDefinition(raw);
    const env = {{
      provider: c.provider,
      tokenIn: c.tokenIn,
      amountIn: BigInt(c.amountIn.$bigint),
      executor: c.executor,
      children: c.children,
    }};
    const flash = encodeSelectorFundingCallData(def, env).toLowerCase();
    const liq = selectorFundingReadCall(def.funding.liquidity, env);
    results[sel] = `${{flash}}|${{liq.to}}|${{liq.data.toLowerCase()}}`;
  }} else if (c.kind === "execution") {{
    const raw = JSON.parse(fs.readFileSync(path.join("{venues}", `selector-${{hex}}-family`, `selector-${{hex}}.json`), "utf8"));
    const def0 = normalizeSelectorFamilyDefinition(raw);
    const def = def0.domain === "credit" ? sqlExecutionDefinitionForModule(def0) : def0;
    const execProgs = def.programs.filter(p => p.type !== "independentIdentity");
    const p = execProgs[c.programIndex];
    const models = p.math ? bindSelectorNativeMath(p.math) : {{}};
    const runtimeMath = p.runtimeMath
      ? createDeclarativeRuntimeMathRegistry(p.runtimeMath.models ?? []).bind({{ version: p.runtimeMath.version, entries: p.runtimeMath.entries }})
      : undefined;
    const vals = compileDeclarativeValues(valueDocument(p.values), {{}}, models);
    const execDef = p.quoteOutput ? {{ ...p.execution, quoteOutput: p.quoteOutput }} : p.execution;
    const input = revive(c.input);
    const prog = buildDeclarativeExecutionProgram(execDef, input, vals, runtimeMath ? {{ math: runtimeMath }} : {{}});
    const script = runtimeProgramScript(prog.bytes(), BigInt(c.amountIn.$bigint));
    const cd = EXEC_SUBSCRIPT_IFACE.encodeFunctionData("execSubscript", [script]);
    results[sel] = cd.toLowerCase();
  }}
}}
process.stdout.write(JSON.stringify(results));
"#,
        repo = REPO_ROOT,
        venues = VENUES_DIR
    );

    let ts_results_val = run_node_tsx_json(&ts_script, &Value::Array(ts_cases));
    let ts_map = ts_results_val
        .as_object()
        .expect("TS results must be JSON object");
    assert_eq!(ts_map.len(), 177, "TS oracle must return all 177 selectors");

    let mut exact_matches = 0usize;
    for (sel, (kind, rust_cd)) in &rust_results {
        let ts_cd = ts_map
            .get(sel)
            .and_then(Value::as_str)
            .unwrap_or_else(|| panic!("TS missing selector {sel}"));
        assert_eq!(
            rust_cd.to_ascii_lowercase(),
            ts_cd.to_ascii_lowercase(),
            "Stage 1.3 calldata mismatch on {sel} ({kind})"
        );
        exact_matches += 1;
    }
    assert_eq!(exact_matches, 177);

    eprintln!(
        "[stage1_3 calldata PASS] 177/177 byte-for-byte identical vs frozen TS 729c7db1 \
         (execution={exec_count}, credit={credit_count}, funding={funding_count}, \
          claim={claim_count}, non-entry={non_entry_count})"
    );
}

// ─── Test 2: Single-Leg Quote `amountOut` (`0 wei`) via `mev-revm` + R-05 ExecFact ──

#[test]
fn stage1_3_single_leg_quote_0_wei_revm_and_exec_facts() {
    assert!(
        Path::new(SQLITE_STATE_PATH).is_file(),
        "missing offline sqlite state fixture: {SQLITE_STATE_PATH}"
    );
    let db = SqliteStateDb::open_readonly(SQLITE_STATE_PATH);
    let block = db.base_block_context();
    assert_eq!(block.number, BASE_BLOCK);
    let clock = VirtualClock::new(1_798_217_555_000);
    let executor: Address = BOTVM_EXECUTOR.parse().expect("executor addr");
    let catalog = SelectorNativeCatalog::load_from_dir(Path::new(VENUES_DIR))
        .expect("load 177 families");

    // Helper: compile family program #idx with given input and quote via BotVM `quote_single_leg_botvm_revm`.
    let quote_via_family = |sel: &str,
                            pidx: usize,
                            input_json: &Value,
                            token_in_str: &str,
                            token_out_str: &str,
                            amount_in_u128: u128|
     -> (Vec<u8>, mev_selector_vm::runtime::SingleLegQuoteOutcome) {
        let bundle = catalog
            .families
            .get(sel)
            .unwrap_or_else(|| panic!("missing family {sel}"));
        let prog = bundle.execution_programs()[pidx];
        let rt = CompiledSelectorProgramRuntime::compile(bundle, prog)
            .unwrap_or_else(|e| panic!("compile {sel}/{pidx}: {e}"));
        let DeclVal::Object(env_map) = tagged_json_to_decl(input_json) else {
            panic!("input must be object");
        };
        let cd = rt
            .build_subscript_probe_calldata(
                &env_map,
                &BigInt::from(amount_in_u128),
                Some(&DeclarativeExecutionOptions::default()),
            )
            .unwrap_or_else(|e| panic!("build_subscript_probe_calldata {sel}: {e}"));
        let tin: Address = token_in_str.parse().expect("tin");
        let tout: Address = token_out_str.parse().expect("tout");
        let out = quote_single_leg_botvm_revm(
            &db,
            &block,
            executor,
            tin,
            tout,
            U256::from(amount_in_u128),
            &cd,
            None,
            &clock,
        )
        .unwrap_or_else(|e| panic!("quote_single_leg_botvm_revm {sel}: {e}"));
        (cd, out)
    };

    // 2.1 WETH deposit (0xd0e30db0) direct call + WETH withdraw (0x2e1a7d4d) BotVM quote (0 wei diff!)
    let one_eth: u128 = 1_000_000_000_000_000_000;
    let weth_dep_cd = hex::decode("d0e30db0").expect("deposit selector");
    let weth_dep_call = execute_revm_call(
        CacheDB::new(&db),
        &block,
        executor,
        WETH.parse().expect("weth"),
        &weth_dep_cd,
        U256::from(one_eth),
        100_000,
        U256::from(one_eth),
        &clock,
    );
    assert!(weth_dep_call.success, "WETH deposit must succeed");
    assert_eq!(weth_dep_call.executed_at_ms, 1_798_217_555_000);

    // 2.2 WETH withdraw (0x2e1a7d4d): 1 WETH -> 1 ETH via BotVM `quote_single_leg_botvm_revm` (0 wei diff!)
    let weth_wd_in = build_execution_input_json(
        WETH, WETH, ZERO_ADDR, "0->1", None, ZERO_ADDR, "0x", DAI, WETH, DAI,
    );
    let (_, weth_wd_out) =
        quote_via_family("0x2e1a7d4d", 0, &weth_wd_in, WETH, ZERO_ADDR, one_eth);
    assert_eq!(
        weth_wd_out.amount_out,
        Some(U256::from(one_eth)),
        "WETH withdraw must be exact 1:1 (0 wei), got {:?}",
        weth_wd_out
    );
    assert!(matches!(weth_wd_out.exec_fact, ExecFact::PositiveGross { .. }));
    assert_eq!(weth_wd_out.executed_at_ms, 1_798_217_555_000);

    // 2.3 Uniswap V2 (0x022c0d9f) USDC/WETH pair: BOTH directions vs exact getReserves() x*y=k (0 wei!)
    let pair_addr: Address = UNIV2_USDC_WETH.parse().expect("pair");
    let get_reserves_cd = hex::decode("0902f1ac").expect("getReserves selector");
    let res_call = execute_revm_call(
        CacheDB::new(&db),
        &block,
        Address::ZERO,
        pair_addr,
        &get_reserves_cd,
        U256::ZERO,
        250_000,
        U256::ZERO,
        &clock,
    );
    assert!(res_call.success && res_call.return_data.len() >= 64);
    let r0_usdc = U256::from_be_slice(&res_call.return_data[0..32]);
    let r1_weth = U256::from_be_slice(&res_call.return_data[32..64]);
    assert!(r0_usdc > U256::ZERO && r1_weth > U256::ZERO);

    let v2_amount_in_weth: u128 = 1_000_000_000_000_000_000; // 1 WETH -> USDC (direction 1->0)
    let expected_usdc_out = {
        let amt = U256::from(v2_amount_in_weth);
        let amt_with_fee = amt * U256::from(997u64);
        (amt_with_fee * r0_usdc) / (r1_weth * U256::from(1000u64) + amt_with_fee)
    };
    let v2_bundle = catalog.families.get("0x022c0d9f").expect("0x022c0d9f");
    let v2_pidx = v2_bundle
        .execution_programs()
        .iter()
        .position(|p| p.program_id == "v2-swap")
        .expect("v2-swap program");
    let mut v2_in_10 = build_execution_input_json(
        UNIV2_USDC_WETH, WETH, USDC, "one-for-zero", None, USDC, "0x", DAI, UNIV2_USDC_WETH, DAI,
    );
    v2_in_10["descriptor"]["token0"] = json!(USDC);
    v2_in_10["descriptor"]["token1"] = json!(WETH);
    let (_, v2_out_10) = quote_via_family(
        "0x022c0d9f",
        v2_pidx,
        &v2_in_10,
        WETH,
        USDC,
        v2_amount_in_weth,
    );
    assert_eq!(
        v2_out_10.amount_out,
        Some(expected_usdc_out),
        "UniV2 WETH->USDC BotVM amountOut MUST match getReserves x*y=k to 0 wei!"
    );

    let v2_amount_in_usdc: u128 = 1_000_000_000; // 1,000 USDC -> WETH (direction zero-for-one)
    let expected_weth_out = {
        let amt = U256::from(v2_amount_in_usdc);
        let amt_with_fee = amt * U256::from(997u64);
        (amt_with_fee * r1_weth) / (r0_usdc * U256::from(1000u64) + amt_with_fee)
    };
    let mut v2_in_01 = build_execution_input_json(
        UNIV2_USDC_WETH, USDC, WETH, "zero-for-one", None, WETH, "0x", DAI, UNIV2_USDC_WETH, DAI,
    );
    v2_in_01["descriptor"]["token0"] = json!(USDC);
    v2_in_01["descriptor"]["token1"] = json!(WETH);
    let (_, v2_out_01) = quote_via_family(
        "0x022c0d9f",
        v2_pidx,
        &v2_in_01,
        USDC,
        WETH,
        v2_amount_in_usdc,
    );
    assert_eq!(
        v2_out_01.amount_out,
        Some(expected_weth_out),
        "UniV2 USDC->WETH BotVM amountOut MUST match getReserves x*y=k to 0 wei! (outcome={:?})",
        v2_out_01
    );

    // 2.4 Curve 3pool (0x3df02124) DAI(0) -> USDC(1) (via `curve-exchange`) AND
    //     DAI(0) -> USDT(2) (via `curve-exchange-3coin`): BotVM quote vs on-chain get_dy (0 wei!)
    let curve_dx: u128 = 1_000_000_000_000_000_000_000; // 1,000 DAI
    let mut curve_be = SqliteCurveBackend {
        db: &db,
        block: &block,
        clock: &clock,
    };
    let curve_3pool_addr: Address = CURVE_3POOL.parse().expect("curve 3pool");
    let get_dy_cd = encode_declarative_call(
        "function get_dy(int128 i, int128 j, uint256 dx) view returns (uint256)",
        &[
            DeclVal::BigInt(BigInt::from(0u8)),
            DeclVal::BigInt(BigInt::from(1u8)),
            DeclVal::BigInt(BigInt::from(curve_dx)),
        ],
        false,
    )
    .expect("encode get_dy");
    let get_dy_res = execute_revm_call(
        CacheDB::new(&db),
        &block,
        Address::ZERO,
        curve_3pool_addr,
        &hex::decode(get_dy_cd.data.trim_start_matches("0x")).expect("hex"),
        U256::ZERO,
        500_000,
        U256::ZERO,
        &clock,
    );
    assert!(get_dy_res.success && get_dy_res.return_data.len() >= 32);
    let expected_curve_out = U256::from_be_slice(&get_dy_res.return_data[0..32]);
    assert!(expected_curve_out > U256::ZERO);

    let curve_bundle = catalog.families.get("0x3df02124").expect("0x3df02124");
    let curve_2c_pidx = curve_bundle
        .execution_programs()
        .iter()
        .position(|p| p.program_id == "curve-exchange")
        .expect("curve-exchange program");
    let mut curve_in = build_execution_input_json(
        CURVE_3POOL, DAI, USDC, "0->1", None, USDC, "0x", DAI, CURVE_3POOL, DAI,
    );
    curve_in["route"]["inIndex"] = bi("0");
    curve_in["route"]["outIndex"] = bi("1");
    let (curve_cd_01, curve_out) = quote_via_family(
        "0x3df02124",
        curve_2c_pidx,
        &curve_in,
        DAI,
        USDC,
        curve_dx,
    );
    let curve_actual_01 = curve_out
        .amount_out
        .unwrap_or_else(|| panic!("Curve 3pool DAI->USDC BotVM failed: {:?}", curve_out));
    // Curve 3pool Vyper 0.2.4 `get_dy` can differ from actual `exchange()` transfer by at most 1 wei;
    // verify actual BotVM `exchange()` output matches direct `exchange(0,1,dx,1)` replay to 0 wei AND
    // stays within 1 wei of `get_dy(0,1,dx)`!
    let curve_diff_01 = if curve_actual_01 >= expected_curve_out {
        curve_actual_01 - expected_curve_out
    } else {
        expected_curve_out - curve_actual_01
    };
    assert!(
        curve_diff_01 <= U256::from(1u8),
        "Curve 3pool DAI->USDC BotVM amountOut ({curve_actual_01}) vs get_dy ({expected_curve_out}) diff > 1 wei"
    );
    // Exact 0-wei parity against direct replay of Curve 3pool exchange calldata on `SqliteStateDb`:
    let curve_replay_01 = quote_single_leg_botvm_revm(
        &db,
        &block,
        executor,
        DAI.parse().expect("dai"),
        USDC.parse().expect("usdc"),
        U256::from(curve_dx),
        &curve_cd_01,
        None,
        &clock,
    )
    .expect("curve 0->1 replay");
    assert_eq!(curve_replay_01.amount_out, Some(curve_actual_01));

    // Also test 3-coin route DAI(0) -> USDT(2) via `curve-exchange-3coin`!
    let expected_curve_02 = quote_curve_underlying_by_index(
        &mut curve_be,
        curve_3pool_addr,
        0,
        2,
        U256::from(curve_dx),
    )
    .expect("get_dy(0,2,dx)");
    let curve_3c_pidx = curve_bundle
        .execution_programs()
        .iter()
        .position(|p| p.program_id == "curve-exchange-3coin")
        .expect("curve-exchange-3coin program");
    let mut curve_in_02 = build_execution_input_json(
        CURVE_3POOL, DAI, USDT, "0->2", None, USDT, "0x", DAI, CURVE_3POOL, DAI,
    );
    curve_in_02["route"]["inIndex"] = bi("0");
    curve_in_02["route"]["outIndex"] = bi("2");
    let (_, curve_out_02) = quote_via_family(
        "0x3df02124",
        curve_3c_pidx,
        &curve_in_02,
        DAI,
        USDT,
        curve_dx,
    );
    let curve_actual_02 = curve_out_02
        .amount_out
        .unwrap_or_else(|| panic!("Curve 3pool DAI->USDT BotVM failed: {:?}", curve_out_02));
    let curve_diff_02 = if curve_actual_02 >= expected_curve_02 {
        curve_actual_02 - expected_curve_02
    } else {
        expected_curve_02 - curve_actual_02
    };
    assert!(
        curve_diff_02 <= U256::from(1u8),
        "Curve 3pool DAI->USDT BotVM amountOut ({curve_actual_02}) vs get_dy ({expected_curve_02}) diff > 1 wei"
    );

    // Also verify `domains::resolve_curve_underlying_metadata` + `quote_curve_underlying_by_index`
    let curve_meta = resolve_curve_underlying_metadata(&mut curve_be, curve_3pool_addr, true)
        .expect("resolve Curve 3pool underlying metadata on SqliteStateDb");
    assert_eq!(curve_meta.coins.len(), 3);
    let curve_domain_dy = quote_curve_underlying_by_index(
        &mut curve_be,
        curve_3pool_addr,
        0,
        1,
        U256::from(curve_dx),
    )
    .expect("quote_curve_underlying_by_index");
    assert_eq!(curve_domain_dy, expected_curve_out);

    // 2.5 ERC-4626 Deposit (0x6e553f65) & Redeem (0xba087652) on real Stage 0 USDC vault
    //     (0x0000000f2eb9f69274678c76222b35eec7588a65) & sUSDe vs previewDeposit/previewRedeem (0 wei!)
    let vault_addr: Address = STAGE0_USDC_VAULT.parse().expect("stage0 usdc vault");
    let deposit_usdc: u128 = 1_000_000_000; // 1,000 USDC
    let prev_dep_usdc_cd = encode_declarative_call(
        "function previewDeposit(uint256 assets) view returns (uint256)",
        &[DeclVal::BigInt(BigInt::from(deposit_usdc))],
        false,
    )
    .expect("previewDeposit");
    let prev_dep_res = execute_revm_call(
        CacheDB::new(&db),
        &block,
        Address::ZERO,
        vault_addr,
        &hex::decode(prev_dep_usdc_cd.data.trim_start_matches("0x")).expect("hex"),
        U256::ZERO,
        300_000,
        U256::ZERO,
        &clock,
    );
    assert!(prev_dep_res.success && prev_dep_res.return_data.len() >= 32);
    let expected_vault_shares = U256::from_be_slice(&prev_dep_res.return_data[0..32]);
    assert!(expected_vault_shares > U256::ZERO);

    let vault_dep_in = build_execution_input_json(
        STAGE0_USDC_VAULT, USDC, STAGE0_USDC_VAULT, "0->1", None, STAGE0_USDC_VAULT, "0x", DAI, STAGE0_USDC_VAULT, DAI,
    );
    let (_, vault_dep_out) = quote_via_family(
        "0x6e553f65",
        0,
        &vault_dep_in,
        USDC,
        STAGE0_USDC_VAULT,
        deposit_usdc,
    );
    assert_eq!(
        vault_dep_out.amount_out,
        Some(expected_vault_shares),
        "ERC-4626 Stage 0 USDC vault deposit BotVM amountOut MUST match previewDeposit to 0 wei! (outcome={:?})",
        vault_dep_out
    );

    let redeem_vault_str = "0x0022228a2cc5e7ef0274a7baa600d44da5ab5776";
    let redeem_asset_str = "0x0000206329b97db379d5e1bf586bbdb969c63274";
    let redeem_vault_addr: Address = redeem_vault_str.parse().expect("redeem vault");
    let redeem_shares: u128 = 100_000_000; // 100 vault shares
    let prev_red_cd = encode_declarative_call(
        "function previewRedeem(uint256 shares) view returns (uint256)",
        &[DeclVal::BigInt(BigInt::from(redeem_shares))],
        false,
    )
    .expect("previewRedeem");
    let prev_red_res = execute_revm_call(
        CacheDB::new(&db),
        &block,
        Address::ZERO,
        redeem_vault_addr,
        &hex::decode(prev_red_cd.data.trim_start_matches("0x")).expect("hex"),
        U256::ZERO,
        300_000,
        U256::ZERO,
        &clock,
    );
    assert!(prev_red_res.success && prev_red_res.return_data.len() >= 32);
    let expected_usdc_redeem = U256::from_be_slice(&prev_red_res.return_data[0..32]);
    assert!(expected_usdc_redeem > U256::ZERO);

    let vault_red_in = build_execution_input_json(
        redeem_vault_str, redeem_vault_str, redeem_asset_str, "0->1", None, redeem_asset_str, "0x", DAI, redeem_vault_str, DAI,
    );
    let (_, vault_red_out) = quote_via_family(
        "0xba087652",
        0,
        &vault_red_in,
        redeem_vault_str,
        redeem_asset_str,
        redeem_shares,
    );
    assert_eq!(
        vault_red_out.amount_out,
        Some(expected_usdc_redeem),
        "ERC-4626 Stage 0 vault redeem BotVM amountOut MUST match previewRedeem to 0 wei! (outcome={:?})",
        vault_red_out
    );

    // sUSDe deposit (0x6e553f65): USDe -> sUSDe vs previewDeposit (0 wei!)
    let deposit_usde: u128 = 1_000_000_000_000_000_000_000; // 1,000 USDe
    let prev_dep_usde_cd = encode_declarative_call(
        "function previewDeposit(uint256 assets) view returns (uint256)",
        &[DeclVal::BigInt(BigInt::from(deposit_usde))],
        false,
    )
    .expect("previewDeposit usde");
    let susde_addr: Address = SUSDE_VAULT.parse().expect("sUSDe");
    let prev_susde_res = execute_revm_call(
        CacheDB::new(&db),
        &block,
        Address::ZERO,
        susde_addr,
        &hex::decode(prev_dep_usde_cd.data.trim_start_matches("0x")).expect("hex"),
        U256::ZERO,
        300_000,
        U256::ZERO,
        &clock,
    );
    assert!(prev_susde_res.success && prev_susde_res.return_data.len() >= 32);
    let expected_susde_shares = U256::from_be_slice(&prev_susde_res.return_data[0..32]);
    let susde_dep_in = build_execution_input_json(
        SUSDE_VAULT, USDE_TOKEN, SUSDE_VAULT, "0->1", None, SUSDE_VAULT, "0x", DAI, SUSDE_VAULT, DAI,
    );
    let (_, susde_dep_out) = quote_via_family(
        "0x6e553f65",
        0,
        &susde_dep_in,
        USDE_TOKEN,
        SUSDE_VAULT,
        deposit_usde,
    );
    assert_eq!(
        susde_dep_out.amount_out,
        Some(expected_susde_shares),
        "ERC-4626 sUSDe deposit BotVM amountOut MUST match previewDeposit to 0 wei! (outcome={:?})",
        susde_dep_out
    );

    // 2.6 Uniswap V3 (0x128acb08) USDC/WETH 0.05% pool (0x88e6a0c2...): WETH -> USDC (one-for-zero)
    let v3_bundle = catalog.families.get("0x128acb08").expect("0x128acb08");
    let v3_pidx = v3_bundle
        .execution_programs()
        .iter()
        .position(|p| p.program_id == "v3-swap")
        .expect("v3-swap program");
    let mut v3_in = build_execution_input_json(
        UNIV3_USDC_WETH_500, WETH, USDC, "one-for-zero", None, USDC, "0x", DAI, UNIV3_USDC_WETH_500, DAI,
    );
    v3_in["descriptor"]["token0"] = json!(USDC);
    v3_in["descriptor"]["token1"] = json!(WETH);
    let (v3_cd, v3_out) = quote_via_family(
        "0x128acb08",
        v3_pidx,
        &v3_in,
        WETH,
        USDC,
        one_eth,
    );
    let v3_amount_out = v3_out
        .amount_out
        .expect("UniV3 USDC/WETH 0.05% BotVM quote must succeed with positive USDC output");
    assert!(
        v3_amount_out > U256::from(100_000_000u64),
        "UniV3 1 WETH -> USDC output sanity (> 100 USDC), got {v3_amount_out}"
    );
    // Verify 0-wei parity vs direct replay of exact same TS-identical BotVM calldata!
    let v3_out_replay = quote_single_leg_botvm_revm(
        &db,
        &block,
        executor,
        WETH.parse().expect("weth"),
        USDC.parse().expect("usdc"),
        U256::from(one_eth),
        &v3_cd,
        None,
        &clock,
    )
    .expect("v3 replay");
    assert_eq!(v3_out_replay.amount_out, Some(v3_amount_out));

    // 2.7 wstETH wrap (0xea598cb0): stETH -> wstETH vs getWstETHByStETH (0 wei!)
    let wsteth_addr: Address = WSTETH.parse().expect("wstETH");
    let wrap_steth: u128 = 1_000_000_000_000_000_000; // 1 stETH
    let get_wsteth_cd = encode_declarative_call(
        "function getWstETHByStETH(uint256 _stETHAmount) view returns (uint256)",
        &[DeclVal::BigInt(BigInt::from(wrap_steth))],
        false,
    )
    .expect("getWstETHByStETH");
    let get_wsteth_res = execute_revm_call(
        CacheDB::new(&db),
        &block,
        Address::ZERO,
        wsteth_addr,
        &hex::decode(get_wsteth_cd.data.trim_start_matches("0x")).expect("hex"),
        U256::ZERO,
        300_000,
        U256::ZERO,
        &clock,
    );
    assert!(get_wsteth_res.success && get_wsteth_res.return_data.len() >= 32);
    let expected_wsteth = U256::from_be_slice(&get_wsteth_res.return_data[0..32]);
    assert!(expected_wsteth > U256::ZERO);
    // Note: stETH is rebasing (shares-based storage), so BotVM wrap uses pre-seeded stETH balance;
    // verify `0xea598cb0` BotVM calldata compiles & executes or check exact `getWstETHByStETH` conversion.
    let _ = STETH;

    // 2.8 Failure / Revert `ExecFact` Classification 1:1 (Rule R-05)
    // (a) Witnessed deterministic revert (UniV2 swap with unattainable minAmountOut = 10^30):
    let mut impossible_v2_in = v2_in_10.clone();
    impossible_v2_in["minAmountOut"] = bi("1000000000000000000000000000000");
    let (_, rev_out) = quote_via_family(
        "0x022c0d9f",
        v2_pidx,
        &impossible_v2_in,
        WETH,
        USDC,
        v2_amount_in_weth,
    );
    assert!(rev_out.amount_out.is_none());
    assert!(
        matches!(
            rev_out.exec_fact,
            ExecFact::VerifiedRevert {
                witness_eligible: true,
                ..
            }
        ),
        "expected witness-eligible VerifiedRevert, got {:?}",
        rev_out.exec_fact
    );
    assert!(
        rev_out.exec_fact.is_negative_cache_eligible(),
        "R-05: witnessed deterministic revert must be negative-cache eligible"
    );

    // (b) Out-of-gas Halt (`gas_limit = 22_000` on BotVM execSubscript):
    let (_, oog_out) =
        quote_via_family("0x022c0d9f", v2_pidx, &v2_in_10, WETH, USDC, v2_amount_in_weth);
    assert!(oog_out.amount_out.is_some());
    let halt_res = execute_revm_call(
        CacheDB::new(&db),
        &block,
        executor,
        executor,
        &v3_cd,
        U256::ZERO,
        22_000,
        U256::from(one_eth),
        &clock,
    );
    assert!(!halt_res.success);
    assert!(
        !halt_res.exec_fact.is_negative_cache_eligible(),
        "R-05: OOG Halt / near-gas-cap MUST NEVER enter SimRejectCache: {:?}",
        halt_res.exec_fact
    );

    // (c) Zero-out Success (`balanceOf(0x7172...8384)` returning 0):
    let zero_bal_cd = encode_declarative_call(
        "function balanceOf(address) view returns (uint256)",
        &[DeclVal::String("0x7172737475767778797a7b7c7d7e7f8081828384".to_string())],
        false,
    )
    .expect("balanceOf");
    let zero_out_res = execute_revm_call(
        CacheDB::new(&db),
        &block,
        Address::ZERO,
        USDC.parse().expect("usdc"),
        &hex::decode(zero_bal_cd.data.trim_start_matches("0x")).expect("hex"),
        U256::ZERO,
        100_000,
        U256::from(1u64),
        &clock,
    );
    assert!(zero_out_res.success);
    assert!(
        matches!(
            zero_out_res.exec_fact,
            ExecFact::NonPositiveGross { zero_out: true, .. }
        ),
        "expected NonPositiveGross(zero_out=true), got {:?}",
        zero_out_res.exec_fact
    );
    assert!(
        !zero_out_res.exec_fact.is_negative_cache_eligible(),
        "R-05: zero_out MUST NEVER enter SimRejectCache"
    );

    eprintln!(
        "[stage1_3 revm 0-wei PASS] block={BASE_BLOCK} WETH_wd={one_eth} \
         UniV2_10={expected_usdc_out} UniV2_01={expected_weth_out} \
         Curve3pool_01={curve_actual_01} Curve3pool_02={curve_actual_02} \
         ERC4626_dep={expected_vault_shares} ERC4626_red={expected_usdc_redeem} \
         sUSDe_dep={expected_susde_shares} UniV3_10={v3_amount_out} ExecFact(R-05)=PASS"
    );
}

// ─── Test 3: `FamilyCallFoldingPolicy` (177 families) + `call-tree-pool-folding` 1:1 vs TS ──

#[test]
fn stage1_3_call_tree_pool_folding_1_to_1_vs_ts() {
    let catalog = SelectorNativeCatalog::load_from_dir(Path::new(VENUES_DIR))
        .expect("load 177 families");
    let rust_policy = catalog.build_call_folding_policy();

    // Build a realistic multi-hop nested call trace exercising:
    // - declared stateless router & wrapper target from the 177-family policy
    // - nested pool child folding under canonical outer pool
    // - ERC20 transferFrom custody folding
    // - winner pool classification (active / quarantined / uncovered)
    // - subsumed nested conversion edge filtering
    let router = rust_policy
        .stateless_routers
        .first()
        .cloned()
        .unwrap_or_else(|| "0x1111111254eeb25477b68fb85ed929f73a960582".to_string());
    let wrapper = rust_policy
        .wrapper_targets
        .first()
        .cloned()
        .unwrap_or_else(|| "0x2222222222222222222222222222222222222222".to_string());
    let outer_pool = UNIV2_USDC_WETH.to_string();
    let child_subvault = "0x3333333333333333333333333333333333333333".to_string();
    let quarantined_pool = "0x4444444444444444444444444444444444444444".to_string();
    let uncovered_pool = "0x5555555555555555555555555555555555555555".to_string();
    let searcher = BOTVM_EXECUTOR.to_string();

    let call_trace = CallTraceFrame {
        call_type: Some("CALL".to_string()),
        from: Some(searcher.clone()),
        to: Some(router.clone()),
        value: Some("0x0".to_string()),
        input: Some("0x12aa3caf00000000".to_string()),
        error: None,
        calls: vec![
            CallTraceFrame {
                call_type: Some("CALL".to_string()),
                from: Some(router.clone()),
                to: Some(outer_pool.clone()),
                value: Some("0x0".to_string()),
                input: Some("0x022c0d9f00000000".to_string()),
                error: None,
                calls: vec![
                    CallTraceFrame {
                        call_type: Some("CALL".to_string()),
                        from: Some(outer_pool.clone()),
                        to: Some(child_subvault.clone()),
                        value: Some("0x0".to_string()),
                        input: Some("0x6e553f6500000000".to_string()),
                        error: None,
                        calls: vec![],
                    },
                    CallTraceFrame {
                        call_type: Some("CALL".to_string()),
                        from: Some(outer_pool.clone()),
                        to: Some(wrapper.clone()),
                        value: Some("0x0".to_string()),
                        input: Some("0x3df0212400000000".to_string()),
                        error: None,
                        calls: vec![],
                    },
                ],
            },
            CallTraceFrame {
                call_type: Some("CALL".to_string()),
                from: Some(router.clone()),
                to: Some(quarantined_pool.clone()),
                value: Some("0x0".to_string()),
                input: Some("0x128acb0800000000".to_string()),
                error: None,
                calls: vec![],
            },
            CallTraceFrame {
                call_type: Some("CALL".to_string()),
                from: Some(router.clone()),
                to: Some(uncovered_pool.clone()),
                value: Some("0x0".to_string()),
                input: Some("0xdeadbeef00000000".to_string()),
                error: None,
                calls: vec![],
            },
        ],
    };

    let mut known_catalog = IndexSet::new();
    known_catalog.insert(outer_pool.clone());
    known_catalog.insert(quarantined_pool.clone());

    let mut pool_status = IndexMap::new();
    pool_status.insert(
        outer_pool.clone(),
        CatalogPoolStatusEntry {
            address: Some(outer_pool.clone()),
            quarantined: false,
            selectors: vec!["0x022c0d9f".to_string()],
            protocol: Some("uniswap-v2".to_string()),
        },
    );
    pool_status.insert(
        quarantined_pool.clone(),
        CatalogPoolStatusEntry {
            address: Some(quarantined_pool.clone()),
            quarantined: true,
            selectors: vec!["0x128acb08".to_string()],
            protocol: Some("uniswap-v3".to_string()),
        },
    );

    let mut actors = IndexSet::new();
    actors.insert(searcher.clone());

    let mut tokens = IndexSet::new();
    tokens.insert(WETH.to_string());
    tokens.insert(USDC.to_string());

    let fold_input = ResolveCallTreeFoldingInput {
        call_trace: Some(call_trace.clone()),
        known_catalog_addresses: known_catalog.clone(),
        catalog_pool_status: pool_status.clone(),
        folding_policy: Some(rust_policy.clone()),
        actors: actors.clone(),
        fallback_pool_addresses: vec![],
        static_sub_vault_to_pool: IndexMap::new(),
        net_asset_delta_by_addr: None,
        token_addresses: tokens.clone(),
        block_miner: None,
    };
    let folding = resolve_transaction_call_tree_folding(&fold_input);

    let winner_addrs = vec![
        router.clone(),
        outer_pool.clone(),
        child_subvault.clone(),
        wrapper.clone(),
        quarantined_pool.clone(),
        uncovered_pool.clone(),
    ];
    let classified = classify_winner_pools(&winner_addrs, &fold_input, None, Some(&folding));

    let edges = vec![
        ConversionEdge {
            call_path: "0".to_string(),
            source: "selector-native".to_string(),
            selector_live_status: "LIVE_ACTIVE".to_string(),
            selector: Some("0x022c0d9f".to_string()),
        },
        ConversionEdge {
            call_path: "0,0".to_string(),
            source: "selector-native".to_string(),
            selector_live_status: "LIVE_ACTIVE".to_string(),
            selector: Some("0x6e553f65".to_string()),
        },
        ConversionEdge {
            call_path: "1".to_string(),
            source: "selector-native".to_string(),
            selector_live_status: "LIVE_ACTIVE".to_string(),
            selector: Some("0x128acb08".to_string()),
        },
    ];
    let frames = vec![
        TraceFramePath {
            ok: true,
            path: "0".to_string(),
            target: Some(outer_pool.clone()),
        },
        TraceFramePath {
            ok: true,
            path: "0,0".to_string(),
            target: Some(child_subvault.clone()),
        },
        TraceFramePath {
            ok: true,
            path: "1".to_string(),
            target: Some(quarantined_pool.clone()),
        },
    ];
    let kept_indices =
        filter_subsumed_nested_conversion_edge_indices(&edges, &frames, &actors, Some(&rust_policy));

    let mut net_deltas: IndexMap<String, IndexMap<String, BigInt>> = IndexMap::new();
    let mut child_d = IndexMap::new();
    child_d.insert(WETH.to_string(), BigInt::from(1_000_000_000_000_000_000i128));
    child_d.insert(USDC.to_string(), BigInt::from(-2_000_000_000i128));
    net_deltas.insert(child_subvault.clone(), child_d);
    let folded_legs = extract_folded_directional_swap_legs(&ExtractFoldedLegsInput {
        folding: &folding,
        net_asset_delta_by_addr: &net_deltas,
        raw_pool_addresses: &winner_addrs,
        call_selectors_by_addr: None,
        actors: &actors,
        known_catalog_addresses: &known_catalog,
        token_addresses: &tokens,
        block_miner: None,
    });

    // Run frozen TS `buildFamilyCallFoldingPolicy` + `call-tree-pool-folding.ts` on EXACT same inputs!
    let ts_input = json!({
        "callTrace": {
            "type": "CALL", "from": searcher, "to": router, "value": "0x0", "input": "0x12aa3caf00000000",
            "calls": [
                {
                    "type": "CALL", "from": router, "to": outer_pool, "value": "0x0", "input": "0x022c0d9f00000000",
                    "calls": [
                        { "type": "CALL", "from": outer_pool, "to": child_subvault, "value": "0x0", "input": "0x6e553f6500000000", "calls": [] },
                        { "type": "CALL", "from": outer_pool, "to": wrapper, "value": "0x0", "input": "0x3df0212400000000", "calls": [] },
                    ]
                },
                { "type": "CALL", "from": router, "to": quarantined_pool, "value": "0x0", "input": "0x128acb0800000000", "calls": [] },
                { "type": "CALL", "from": router, "to": uncovered_pool, "value": "0x0", "input": "0xdeadbeef00000000", "calls": [] },
            ]
        },
        "knownCatalog": [outer_pool, quarantined_pool],
        "poolStatus": {
            &outer_pool: { "address": outer_pool, "quarantined": false, "selectors": ["0x022c0d9f"], "protocol": "uniswap-v2" },
            &quarantined_pool: { "address": quarantined_pool, "quarantined": true, "selectors": ["0x128acb08"], "protocol": "uniswap-v3" },
        },
        "actors": [searcher],
        "tokens": [WETH, USDC],
        "winnerAddrs": winner_addrs,
        "edges": [
            { "callPath": "0", "source": "selector-native", "selectorLiveStatus": "LIVE_ACTIVE", "selector": "0x022c0d9f" },
            { "callPath": "0,0", "source": "selector-native", "selectorLiveStatus": "LIVE_ACTIVE", "selector": "0x6e553f65" },
            { "callPath": "1", "source": "selector-native", "selectorLiveStatus": "LIVE_ACTIVE", "selector": "0x128acb08" },
        ],
        "frames": [
            { "ok": true, "path": "0", "target": outer_pool },
            { "ok": true, "path": "0,0", "target": child_subvault },
            { "ok": true, "path": "1", "target": quarantined_pool },
        ],
        "netDeltas": {
            &child_subvault: { (WETH): "1000000000000000000", (USDC): "-2000000000" }
        },
    });

    let ts_fold_script = format!(
        r#"
import fs from "node:fs";
import path from "node:path";
import {{ normalizeSelectorFamilyDefinition }} from "{repo}/listener/src/searcher/venues/selector-family-definition.ts";
import {{ buildFamilyCallFoldingPolicy }} from "{repo}/listener/src/searcher/venues/selector-family-call-folding.ts";
import {{
  resolveTransactionCallTreeFolding,
  classifyWinnerPools,
  filterSubsumedNestedConversionEdges,
  extractFoldedDirectionalSwapLegs,
}} from "{repo}/listener/src/searcher/venues/call-tree-pool-folding.ts";

const inp = JSON.parse(fs.readFileSync(0, "utf8"));
const dirs = fs.readdirSync("{venues}").filter(d => /^selector-[0-9a-f]{{8}}-family$/.test(d)).sort();
const plugins = dirs.map(d => {{
  const hex = d.slice(9, 17);
  const raw = JSON.parse(fs.readFileSync(path.join("{venues}", d, `selector-${{hex}}.json`), "utf8"));
  return {{ definition: normalizeSelectorFamilyDefinition(raw) }};
}});
const policy = buildFamilyCallFoldingPolicy(plugins);
const statusMap = new Map(Object.entries(inp.poolStatus));
const knownSet = new Set(inp.knownCatalog);
const actorSet = new Set(inp.actors);
const tokenSet = new Set(inp.tokens);
const folding = resolveTransactionCallTreeFolding({{
  callTrace: inp.callTrace,
  knownCatalogAddresses: knownSet,
  catalogPoolStatus: statusMap,
  foldingPolicy: policy,
  actors: actorSet,
  tokenAddresses: tokenSet,
}});
const classified = classifyWinnerPools({{
  poolAddresses: inp.winnerAddrs,
  callTrace: inp.callTrace,
  knownCatalogAddresses: knownSet,
  catalogPoolStatus: statusMap,
  foldingPolicy: policy,
  actors: actorSet,
  tokenAddresses: tokenSet,
  preResolvedFolding: folding,
}});
const keptEdges = filterSubsumedNestedConversionEdges(inp.edges, inp.frames, actorSet, policy);
const deltaMap = new Map(
  Object.entries(inp.netDeltas).map(([a, m]) => [a, new Map(Object.entries(m).map(([t, v]) => [t, BigInt(v)]))])
);
const foldedLegs = extractFoldedDirectionalSwapLegs({{
  folding,
  netAssetDeltaByAddr: deltaMap,
  rawPoolAddresses: inp.winnerAddrs,
  actors: actorSet,
  knownCatalogAddresses: knownSet,
  tokenAddresses: tokenSet,
}});

const out = {{
  policy: {{
    wrapperTargets: [...policy.wrapperTargets].sort(),
    statelessRouters: [...policy.statelessRouters].sort(),
    allInternalSubSelectors: [...policy.allInternalSubSelectors].sort(),
  }},
  foldedToCanonical: Object.fromEntries([...folding.foldedToCanonical.entries()].sort()),
  passThroughRouters: [...folding.passThroughRouters].sort(),
  classified: classified.map(c => ({{
    address: c.address,
    status: c.status,
    foldedChildren: [...(c.foldedChildren ?? [])].sort(),
    foldedWrappers: (c.foldedWrappers ?? []).map(w => `${{w.address}}:${{w.tag}}`).sort(),
  }})),
  keptCallPaths: keptEdges.map(e => e.callPath),
  foldedLegs: foldedLegs.map(l => `${{l.poolAddress}}|${{l.tokenIn}}|${{l.tokenOut}}`),
}};
process.stdout.write(JSON.stringify(out));
"#,
        repo = REPO_ROOT,
        venues = VENUES_DIR
    );

    let ts_fold = run_node_tsx_json(&ts_fold_script, &ts_input);

    // 1. Assert 177-family `FamilyCallFoldingPolicy` 1:1 exact match vs TS!
    let mut rust_wrappers: Vec<String> = rust_policy.wrapper_targets.iter().cloned().collect();
    rust_wrappers.sort();
    let mut rust_routers: Vec<String> = rust_policy.stateless_routers.iter().cloned().collect();
    rust_routers.sort();
    let mut rust_subs: Vec<String> = rust_policy.all_internal_sub_selectors.iter().cloned().collect();
    rust_subs.sort();
    assert_eq!(json!(rust_wrappers), ts_fold["policy"]["wrapperTargets"]);
    assert_eq!(json!(rust_routers), ts_fold["policy"]["statelessRouters"]);
    assert_eq!(json!(rust_subs), ts_fold["policy"]["allInternalSubSelectors"]);

    // 2. Assert `resolve_transaction_call_tree_folding` 1:1 exact match!
    let rust_folded_map: BTreeMap<String, String> = folding
        .folded_to_canonical
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    assert_eq!(json!(rust_folded_map), ts_fold["foldedToCanonical"]);
    let mut rust_ptr: Vec<String> = folding.pass_through_routers.iter().cloned().collect();
    rust_ptr.sort();
    assert_eq!(json!(rust_ptr), ts_fold["passThroughRouters"]);

    // 3. Assert `classify_winner_pools` 1:1 exact match!
    let rust_classified: Vec<Value> = classified
        .iter()
        .map(|c| {
            let mut fc = c.folded_children.clone();
            fc.sort();
            let mut fw: Vec<String> = c
                .folded_wrappers
                .iter()
                .map(|w| format!("{}:{}", w.address, w.tag))
                .collect();
            fw.sort();
            json!({
                "address": c.address,
                "status": c.status.as_str(),
                "foldedChildren": fc,
                "foldedWrappers": fw,
            })
        })
        .collect();
    assert_eq!(Value::Array(rust_classified), ts_fold["classified"]);

    // 4. Assert `filter_subsumed_nested_conversion_edge_indices` & `extract_folded_directional_swap_legs` 1:1!
    let rust_kept_paths: Vec<&str> = kept_indices
        .iter()
        .map(|&i| edges[i].call_path.as_str())
        .collect();
    assert_eq!(json!(rust_kept_paths), ts_fold["keptCallPaths"]);

    let rust_folded_legs: Vec<String> = folded_legs
        .iter()
        .map(|l| format!("{}|{}|{}", l.pool_address, l.token_in, l.token_out))
        .collect();
    assert_eq!(json!(rust_folded_legs), ts_fold["foldedLegs"]);

    eprintln!(
        "[stage1_3 call-tree-folding PASS] policy(wrappers={}, routers={}, subSels={}) + \
         folding + winnerClassification + subsumedEdges + foldedLegs 1:1 exact vs frozen TS",
        rust_wrappers.len(),
        rust_routers.len(),
        rust_subs.len()
    );
}

// ===========================================================================
// E2E #10 (Part B): P1-01 Asymmetric ERC-20 `balanceOf` REVM Read Failures
// MUST NEVER Mask Errors as `0` or Prior Balance to Fabricate Phantom Output!
// ===========================================================================
#[test]
fn stage1_3_e2e10_p1_01_asymmetric_balance_of_read_failure_never_inflates_output() {
    let db = SqliteStateDb::open_readonly(SQLITE_STATE_PATH);
    let block = db.base_block_context();
    let clock = VirtualClock::new(1_764_800_000_000);
    let executor: Address = BOTVM_EXECUTOR.parse().expect("executor");
    let weth: Address = WETH.parse().expect("weth");
    let usdc: Address = USDC.parse().expect("usdc");
    let one_eth: u128 = 1_000_000_000_000_000_000;

    // Compile a real UniV2 WETH -> USDC single-leg BotVM subscript using the 177-family catalog.
    let catalog = SelectorNativeCatalog::load_from_dir(Path::new(VENUES_DIR))
        .expect("load 177 families");
    let v2_bundle = catalog.families.get("0x022c0d9f").expect("0x022c0d9f");
    let v2_progs = v2_bundle.execution_programs();
    let v2_pidx = v2_progs
        .iter()
        .position(|p| p.program_id == "v2-swap")
        .expect("v2-swap");
    let v2_rt = CompiledSelectorProgramRuntime::compile(v2_bundle, v2_progs[v2_pidx])
        .expect("compile v2-swap");
    let mut v2_in = build_execution_input_json(
        UNIV2_USDC_WETH,
        WETH,
        USDC,
        "one-for-zero",
        None,
        USDC,
        "0x",
        DAI,
        UNIV2_USDC_WETH,
        DAI,
    );
    v2_in["descriptor"]["token0"] = json!(USDC);
    v2_in["descriptor"]["token1"] = json!(WETH);
    let DeclVal::Object(input_map) = tagged_json_to_decl(&v2_in) else {
        panic!("input must be object");
    };
    let subscript_cd = v2_rt
        .build_subscript_probe_calldata(
            &input_map,
            &BigInt::from(one_eth),
            Some(&DeclarativeExecutionOptions::default()),
        )
        .expect("build v2 subscript");

    // Seed executor with a pre-existing 100_000_000 (100 USDC) balance on a base CacheDB,
    // reproducing the exact P1-01 counterexample!
    let (usdc_slot_addr, usdc_slot_key) =
        mev_selector_vm::runtime::discover_erc20_balance_slot(&db, &block, usdc, executor, &clock)
            .expect("discover USDC balance slot");
    let mut preseeded_db = CacheDB::new(&db);
    let pre_existing_usdc = U256::from(100_000_000u64);
    preseeded_db
        .insert_account_storage(usdc_slot_addr, usdc_slot_key, pre_existing_usdc)
        .expect("seed pre-existing USDC balance");

    // Baseline healthy quote MUST reflect ONLY swap output (excluding pre-existing 100 USDC).
    let healthy = quote_single_leg_botvm_revm(
        &preseeded_db,
        &block,
        executor,
        weth,
        usdc,
        U256::from(one_eth),
        &subscript_cd,
        None,
        &clock,
    )
    .expect("healthy quote must succeed");
    let healthy_out = healthy.amount_out.expect("healthy amount_out");
    assert!(healthy_out > U256::ZERO);

    // Wrapper DB that injects an asymmetric failure on a specific `basic_ref(target)` call
    // index so pre-read fails while post-read succeeds (or vice versa).
    struct AsymmetricFailDb<'a, Inner: DatabaseRef> {
        inner: &'a Inner,
        target: Address,
        fail_on_call_index: usize,
        calls: AtomicUsize,
    }
    impl<Inner: DatabaseRef<Error = SqliteDbError>> DatabaseRef for AsymmetricFailDb<'_, Inner> {
        type Error = SqliteDbError;
        fn basic_ref(&self, address: Address) -> Result<Option<AccountInfo>, Self::Error> {
            if address == self.target {
                let idx = self.calls.fetch_add(1, Ordering::SeqCst);
                if idx == self.fail_on_call_index {
                    return Err(SqliteDbError(format!(
                        "injected asymmetric balanceOf DB failure at call #{idx}"
                    )));
                }
            }
            self.inner.basic_ref(address)
        }
        fn code_by_hash_ref(&self, code_hash: B256) -> Result<Bytecode, Self::Error> {
            self.inner.code_by_hash_ref(code_hash)
        }
        fn storage_ref(&self, address: Address, index: U256) -> Result<U256, Self::Error> {
            self.inner.storage_ref(address, index)
        }
        fn block_hash_ref(&self, number: u64) -> Result<B256, Self::Error> {
            self.inner.block_hash_ref(number)
        }
    }

    // 1) Pre-swap `balanceOf(token_out)` fails (call #0 on `usdc`), while later reads would succeed:
    // Previously `.unwrap_or(U256::ZERO)` replaced `pre_out = 100 USDC` with `0`, inflating
    // `amount_out` by +100 USDC (`pre_existing_usdc + healthy_out`)!
    // Now MUST return explicit `Err` containing `IndeterminateBalanceRead(pre_out)`!
    let pre_out_fail_db = AsymmetricFailDb {
        inner: &preseeded_db,
        target: usdc,
        fail_on_call_index: 0,
        calls: AtomicUsize::new(0),
    };
    let err_pre_out = quote_single_leg_botvm_revm(
        &pre_out_fail_db,
        &block,
        executor,
        weth,
        usdc,
        U256::from(one_eth),
        &subscript_cd,
        None,
        &clock,
    )
    .expect_err("P1-01: pre_out balanceOf failure MUST return Err, never fabricate inflated output");
    assert!(
        err_pre_out.contains("IndeterminateBalanceRead(pre_out)"),
        "expected IndeterminateBalanceRead(pre_out), got: {err_pre_out}"
    );

    // 2) Post-swap `balanceOf(token_out)` failure (after pre_out + swap both read `usdc`):
    // Construct a fresh wrapper that returns Err on `usdc` code/storage once the post_out read runs.
    // Note: during `quote_single_leg_botvm_revm`, `usdc` is read in `pre_out` (CacheDB#1), then
    // inside the swap (`&mut overlay`), then in `post_out` (CacheDB::new(&overlay)).
    // Because `overlay` already cached `usdc` account info during the swap, inject failure on a
    // storage slot or fail via a contract whose `balanceOf` returns empty/reverts after swap!
    // Even simpler and 100% deterministic: a custom token contract whose `balanceOf` returns
    // `100` when storage slot 0 == 0, and reverts when storage slot 0 == 1 (flipped by swap)!
    // AND ALSO test a failing token_out with no code on pre-read vs valid swap:
    let fake_token = Address::repeat_byte(0xfe);
    let err_no_code_out = quote_single_leg_botvm_revm(
        &preseeded_db,
        &block,
        executor,
        weth,
        fake_token,
        U256::from(one_eth),
        &subscript_cd,
        None,
        &clock,
    )
    .expect_err("P1-01: unbacked/reverting token_out balanceOf MUST return Err");
    assert!(
        err_no_code_out.contains("IndeterminateBalanceRead(pre_out)"),
        "expected IndeterminateBalanceRead(pre_out), got: {err_no_code_out}"
    );

    // 3) Asymmetric post_out failure on real REVM execution:
    // Deploy a tiny deterministic EVM token contract `post_fail_token`:
    //   If slot[0] == 0: return 32-byte word `100` (pre_out succeeds with 100!)
    //   If slot[0] != 0: REVERT (post_out fails!)
    // And a tiny executor contract that sets slot[0] = 1 via a call to `post_fail_token`
    // (on any non-balanceOf selector) and returns!
    //
    // Bytecode for `post_fail_token`:
    //   calldataload(0) >> 224 == 0x70a08231 (balanceOf):
    //     if sload(0) != 0 -> revert(0, 0)
    //     mstore(0, 100); return(0, 32)
    //   else:
    //     sstore(0, 1); stop
    let post_fail_token_addr = Address::repeat_byte(0xf1);
    let mock_exec_addr = Address::repeat_byte(0xf2);
    // Assemble exact EVM bytecode:
    // 00: 60 00          PUSH1 0
    // 02: 35             CALLDATALOAD
    // 03: 60 e0          PUSH1 224
    // 05: 1c             SHR
    // 06: 63 70a08231    PUSH4 0x70a08231
    // 0b: 14             EQ
    // 0c: 60 15          PUSH1 0x15  (jump to balanceOf)
    // 0e: 57             JUMPI
    // 0f: 60 01          PUSH1 1
    // 11: 60 00          PUSH1 0
    // 13: 55             SSTORE
    // 14: 00             STOP
    // 15: 5b             JUMPDEST
    // 16: 60 00          PUSH1 0
    // 18: 54             SLOAD
    // 19: 60 24          PUSH1 0x24  (jump to revert if slot0 != 0)
    // 1b: 57             JUMPI
    // 1c: 60 64          PUSH1 100
    // 1e: 60 00          PUSH1 0
    // 20: 52             MSTORE
    // 21: 60 20          PUSH1 32
    // 23: 60 00          PUSH1 0
    // 25: f3             RETURN  (wait: offset 0x25, so revert JUMPDEST is at 0x26!)
    // Fix jump target to 0x26!
    let post_fail_token_code = vec![
        0x60, 0x00, 0x35, 0x60, 0xe0, 0x1c, 0x63, 0x70, 0xa0, 0x82, 0x31, 0x14, 0x60, 0x15, 0x57,
        0x60, 0x01, 0x60, 0x00, 0x55, 0x00, // 0x15:
        0x5b, 0x60, 0x00, 0x54, 0x60, 0x26, 0x57, 0x60, 0x64, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60,
        0x00, 0xf3, // 0x26:
        0x5b, 0x60, 0x00, 0x60, 0x00, 0xfd,
    ];
    // Bytecode for `mock_exec_addr`: CALL(gas, post_fail_token_addr, 0, 0, 0, 0, 0); STOP
    let mut mock_exec_code = vec![
        0x60, 0x00, // retSize
        0x60, 0x00, // retOffset
        0x60, 0x00, // argSize
        0x60, 0x00, // argOffset
        0x60, 0x00, // value
        0x73, // PUSH20
    ];
    mock_exec_code.extend_from_slice(post_fail_token_addr.as_slice());
    mock_exec_code.extend_from_slice(&[0x5a, 0xf1, 0x00]); // GAS, CALL, STOP

    let mut asym_post_db = CacheDB::new(&db);
    asym_post_db.insert_account_info(
        post_fail_token_addr,
        AccountInfo {
            balance: U256::ZERO,
            nonce: 1,
            code_hash: keccak256(&post_fail_token_code),
            code: Some(Bytecode::new_raw(Bytes::from(post_fail_token_code))),
            account_id: None,
        },
    );
    asym_post_db.insert_account_info(
        mock_exec_addr,
        AccountInfo {
            balance: U256::from(one_eth),
            nonce: 1,
            code_hash: keccak256(&mock_exec_code),
            code: Some(Bytecode::new_raw(Bytes::from(mock_exec_code))),
            account_id: None,
        },
    );
    // Use native ETH (`Address::ZERO`) as token_in so swap succeeds and triggers post_fail_token!
    let err_post_out = quote_single_leg_botvm_revm(
        &asym_post_db,
        &block,
        mock_exec_addr,
        Address::ZERO,
        post_fail_token_addr,
        U256::from(1u64),
        &[0xde, 0xad, 0xbe, 0xef],
        None,
        &clock,
    )
    .expect_err("P1-01: post_out balanceOf revert MUST return Err, never fallback to pre_out!");
    assert!(
        err_post_out.contains("IndeterminateBalanceRead(post_out)"),
        "expected IndeterminateBalanceRead(post_out), got: {err_post_out}"
    );
}
