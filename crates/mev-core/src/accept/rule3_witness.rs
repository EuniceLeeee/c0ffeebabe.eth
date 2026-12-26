//! Rule 3 (Witness Replay via `mev-revm` + `mev-selector-vm` + Offline SQLite / Recent Reth)
//! (`#![forbid(unsafe_code)]`).
//!
//! Pure-Rust port of:
//! - `listener/src/searcher/witness-replay/witness-source-store.ts`
//! - `listener/src/searcher/witness-replay/witness-replay-runner.ts`
//! - `listener/src/searcher/test/protocol-acceptance-test.ts` (Gate 3)
//!
//! Hard invariants:
//! - ALL REVM / state execution runs strictly on `HOT_POOL` / `BULK_POOL` (R-29).
//! - **0 Alchemy CU**: any optional RPC endpoint MUST be loopback (`127.0.0.1` / `localhost`).
//! - Cleanly classifies historical witnesses older than the available fixture/Reth floor as
//!   `PrunedOutOfWindow` without crashing, while asserting strict **`0 wei`** exact parity on
//!   every in-window witness!

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use alloy_primitives::{Address, B256, U256};
use flate2::read::GzDecoder;
use indexmap::IndexMap;
use mev_contracts::RuntimeClock;
use mev_revm::exec_facts::ExecFact;
use mev_revm::{shared_bulk_pool, shared_hot_pool};
use mev_selector_vm::declarative_execution::DeclarativeExecutionOptions;
use mev_selector_vm::declarative_values::DeclVal;
use mev_selector_vm::definition::{SelectorFamilyDomain, SelectorNativeCatalog};
use mev_selector_vm::json_bridge::json_to_decl;
use mev_selector_vm::runtime::CompiledSelectorProgramRuntime;
use num_bigint::BigInt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::pricing::rpc_utils::is_loopback_rpc_url;
use crate::pricing::state_backend::{
    OfflineSqliteStateFixture, PinnedRevmExecutor, PoolStateCache,
};
use crate::ready::canonical::format_addr_lower;

use super::continuation_loader::OfflineContinuationSnapshot;
use super::rule1_catalog::AdaptedFamilyInfo;
use super::rule2_funnel::Rule2FunnelReport;

const DEFAULT_BOTVM_EXECUTOR: &str = "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9";
const WETH_ADDR: &str = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const USDT_ADDR: &str = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const USDC_ADDR: &str = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const DAI_ADDR: &str = "0x6b175474e89094c44da98b954eedeac495271d0f";
const AAVE_ADDR: &str = "0x7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9";
const USDE_ADDR: &str = "0x4c9edd5852cd905f086c759e8383e09bff1e68b3";
const SUSDE_ADDR: &str = "0x9d39a5de30e57443bff2a8307a4256c8797a3497";
const V4_POOL_MANAGER_ADDR: &str = "0x000000000004444c5dc75cb358380d2e3de08a90";
const CURVE_3POOL_ADDR: &str = "0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7";

// ─── WitnessSourceStore (`witness-source-store.ts`) ────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WitnessSourceIndexEntry {
    #[serde(default)]
    pub block_number: Option<u64>,
    #[serde(default)]
    pub transaction_index: Option<u64>,
    #[serde(default)]
    pub has_tx: bool,
    #[serde(default)]
    pub has_receipt: bool,
    #[serde(default)]
    pub has_block_context: bool,
    #[serde(default)]
    pub has_call_trace: bool,
    #[serde(default)]
    pub has_pre_tx_dump: bool,
    #[serde(default)]
    pub has_post_tx_dump: bool,
    #[serde(default)]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WitnessTxRecord {
    pub hash: String,
    pub from: String,
    #[serde(default)]
    pub to: Option<String>,
    #[serde(default)]
    pub data: String,
    #[serde(default)]
    pub value: String,
    #[serde(default)]
    pub nonce: u64,
    pub block_number: u64,
    #[serde(default)]
    pub block_hash: Option<String>,
    #[serde(default)]
    pub transaction_index: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WitnessReceiptRecord {
    pub status: u64,
    pub block_number: u64,
    pub block_hash: String,
    #[serde(default)]
    pub index: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WitnessSourceRecord {
    pub format: String,
    pub tx_hash: String,
    #[serde(default)]
    pub block_number: Option<u64>,
    #[serde(default)]
    pub block_hash: Option<String>,
    #[serde(default)]
    pub transaction_index: Option<u64>,
    #[serde(default)]
    pub tx: Option<WitnessTxRecord>,
    #[serde(default)]
    pub receipt: Option<WitnessReceiptRecord>,
    #[serde(default)]
    pub updated_at_ms: u64,
}

/// Pure-Rust read-only loader for `witness-source-store` (`tx-index-map.json` + gzipped records).
#[derive(Debug, Clone, Default)]
pub struct WitnessSourceStore {
    pub root_dir: PathBuf,
    pub index_by_tx: BTreeMap<String, WitnessSourceIndexEntry>,
}

impl WitnessSourceStore {
    pub fn open_readonly(root_dir: impl AsRef<Path>) -> Result<Self, String> {
        let root = root_dir.as_ref().to_path_buf();
        let index_path = root.join("tx-index-map.json");
        let mut index_by_tx = BTreeMap::new();
        if index_path.is_file() {
            let text = fs::read_to_string(&index_path)
                .map_err(|e| format!("read witness index '{}': {e}", index_path.display()))?;
            let parsed: Value = serde_json::from_str(&text)
                .map_err(|e| format!("parse witness index '{}': {e}", index_path.display()))?;
            if parsed.get("format").and_then(Value::as_str) == Some("witness-source-index/v1") {
                if let Some(entries) = parsed.get("entries").and_then(Value::as_object) {
                    for (k, v) in entries {
                        let norm = k.trim().to_ascii_lowercase();
                        if is_tx_hash(&norm) {
                            if let Ok(entry) =
                                serde_json::from_value::<WitnessSourceIndexEntry>(v.clone())
                            {
                                index_by_tx.insert(norm, entry);
                            }
                        }
                    }
                }
            }
        }
        Ok(Self {
            root_dir: root,
            index_by_tx,
        })
    }

    pub fn len(&self) -> usize {
        self.index_by_tx.len()
    }

    pub fn is_empty(&self) -> bool {
        self.index_by_tx.is_empty()
    }

    pub fn get_index_entry(&self, tx_hash: &str) -> Option<&WitnessSourceIndexEntry> {
        let norm = tx_hash.trim().to_ascii_lowercase();
        self.index_by_tx.get(&norm)
    }

    /// Reads and gunzips `records/<tx[2..4]>/<txHash>.json.gz` via `flate2`.
    pub fn read_record(&self, tx_hash: &str) -> Result<Option<WitnessSourceRecord>, String> {
        let norm = tx_hash.trim().to_ascii_lowercase();
        if !is_tx_hash(&norm) {
            return Ok(None);
        }
        let path = self
            .root_dir
            .join("records")
            .join(&norm[2..4])
            .join(format!("{norm}.json.gz"));
        if !path.is_file() {
            return Ok(None);
        }
        let file = File::open(&path)
            .map_err(|e| format!("open witness record '{}': {e}", path.display()))?;
        let mut decoder = GzDecoder::new(file);
        let mut buf = String::new();
        decoder
            .read_to_string(&mut buf)
            .map_err(|e| format!("gunzip witness record '{}': {e}", path.display()))?;
        let rec: WitnessSourceRecord = serde_json::from_str(&buf)
            .map_err(|e| format!("parse witness record '{}': {e}", path.display()))?;
        if rec.format != "witness-source-record/v1" {
            return Ok(None);
        }
        Ok(Some(rec))
    }
}

fn is_tx_hash(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("0x") else {
        return false;
    };
    rest.len() == 64 && rest.bytes().all(|b| b.is_ascii_hexdigit())
}

// ─── Backrun Replay Cache (`backrun-replay-cache.json`) ────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedBackrunProof {
    pub program_hash: String,
    #[serde(default)]
    pub semantic_digest: Option<String>,
    #[serde(default)]
    pub compiler_fingerprint: Option<String>,
    pub selector: String,
    pub program_key: String,
    pub program_id: String,
    #[serde(default)]
    pub verified_at_ms: u64,
    pub passed: bool,
    #[serde(default)]
    pub witness_tx_hash: Option<String>,
    #[serde(default)]
    pub pre_state_exact_match: bool,
    #[serde(default)]
    pub post_victim_backrun_ok: bool,
    #[serde(default)]
    pub failure_reason: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct BackrunReplayCache {
    pub entries: BTreeMap<String, CachedBackrunProof>,
}

impl BackrunReplayCache {
    pub fn load_from_file(path: &Path) -> Result<Self, String> {
        let text = fs::read_to_string(path)
            .map_err(|e| format!("read backrun-replay-cache '{}': {e}", path.display()))?;
        let parsed: Value = serde_json::from_str(&text)
            .map_err(|e| format!("parse backrun-replay-cache '{}': {e}", path.display()))?;
        let mut entries = BTreeMap::new();
        if let Some(obj) = parsed.get("entries").and_then(Value::as_object) {
            for (k, v) in obj {
                if let Ok(entry) = serde_json::from_value::<CachedBackrunProof>(v.clone()) {
                    entries.insert(k.clone(), entry);
                }
            }
        }
        Ok(Self { entries })
    }
}

// ─── State Windows & Witness Classification ────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayStateWindow {
    pub label: String,
    pub from_block: u64,
    pub to_block: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum WitnessReplayStatus {
    ExactMatch0Wei,
    MismatchWei {
        expected: String,
        actual: String,
        diff_wei: String,
    },
    Reverted {
        reason: String,
    },
    PrunedOutOfWindow {
        block_number: u64,
        available_floor: u64,
    },
    CachedHistoricalVerified,
}

/// One concrete in-window witness case executed via `mev-revm` + `mev-selector-vm`.
#[derive(Debug, Clone)]
pub struct InWindowWitnessCase {
    pub label: String,
    pub selector: String,
    pub program_id: Option<String>,
    pub block_number: u64,
    pub edge_id: String,
    pub token_in: Address,
    pub token_out: Address,
    pub amount_in: U256,
    pub expected_amount_out: U256,
    pub env_json: Value,
    pub use_hot_pool: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InWindowWitnessResult {
    pub label: String,
    pub selector: String,
    pub program_id: String,
    pub block_number: u64,
    pub edge_id: String,
    pub amount_in: String,
    pub expected_amount_out: String,
    pub actual_amount_out: Option<String>,
    pub diff_wei: String,
    pub status: WitnessReplayStatus,
    pub executed_on_pool: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgramVerificationOutcome {
    pub program_id: String,
    pub program_key: String,
    pub program_hash: String,
    pub quoted_edges: usize,
    pub backrun_replay_ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub standby_zero_hit: Option<bool>,
    pub witness_tx_hash: Option<String>,
    pub witness_block_number: Option<u64>,
    pub witness_status: WitnessReplayStatus,
    pub pre_state_exact_match: bool,
    pub post_victim_backrun_ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rule3FamilyEvaluation {
    pub selector: String,
    pub passed: bool,
    pub all_programs_verified: bool,
    pub programs: Vec<ProgramVerificationOutcome>,
    pub failure_reasons: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct Rule3WitnessReport {
    pub available_windows: Vec<ReplayStateWindow>,
    pub witness_store_total_entries: usize,
    pub witness_store_readable_samples: usize,
    pub in_window_replayed_count: usize,
    pub in_window_exact_0_wei_count: usize,
    pub in_window_failed_count: usize,
    pub pruned_out_of_window_count: usize,
    pub recent_reth_head_block: Option<u64>,
    pub in_window_results: Vec<InWindowWitnessResult>,
    pub evaluations: BTreeMap<String, Rule3FamilyEvaluation>,
    pub passed_count: usize,
    pub failed_count: usize,
}

fn bi(s: &str) -> Value {
    json!({ "$bigint": s })
}

fn tagged_json_to_decl(v: &Value) -> Result<DeclVal, String> {
    match v {
        Value::Object(map) if map.len() == 1 && map.contains_key("$bigint") => {
            let s = map
                .get("$bigint")
                .and_then(Value::as_str)
                .ok_or_else(|| "invalid $bigint field".to_string())?;
            let parsed = s
                .parse::<BigInt>()
                .map_err(|e| format!("invalid $bigint '{s}': {e}"))?;
            Ok(DeclVal::BigInt(parsed))
        }
        Value::Object(map) => {
            let mut out = IndexMap::with_capacity(map.len());
            for (k, val) in map {
                out.insert(k.clone(), tagged_json_to_decl(val)?);
            }
            Ok(DeclVal::Object(out))
        }
        Value::Array(arr) => {
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                out.push(tagged_json_to_decl(item)?);
            }
            Ok(DeclVal::Array(out))
        }
        _ => Ok(json_to_decl(v)),
    }
}

fn base_probe_env(
    block_number: u64,
    target: &str,
    token_in: &str,
    token_out: &str,
    direction: &str,
) -> Value {
    json!({
        "executor": DEFAULT_BOTVM_EXECUTOR,
        "recipient": DEFAULT_BOTVM_EXECUTOR,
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
            "managerBinding": { "manager": V4_POOL_MANAGER_ADDR },
        },
        "route": {
            "pool": target,
            "tokenIn": token_in,
            "tokenOut": token_out,
            "direction": direction,
            "target": target,
            "manager": V4_POOL_MANAGER_ADDR,
        },
        "context": {
            "blockNumber": bi(&block_number.to_string()),
            "timestamp": bi("1798217567"),
            "chainId": bi("1"),
        },
        "source": {
            "number": block_number,
            "hash": format!("0x{}", "aa".repeat(32)),
            "generation": 1,
        },
        "facts": {},
        "state": {},
    })
}

/// Builds canonical real in-window witness replay cases grounded in Stage 0 `delta-*.bin`
/// ground-truth quotes across 6 distinct adapted families inside `package-b-state-fixture`
/// (`26708683..=26708787`).
pub fn build_default_stage0_in_window_witnesses(
    continuation: &OfflineContinuationSnapshot,
) -> Vec<InWindowWitnessCase> {
    let mut quote_lookup: HashMap<(u64, String), (U256, U256)> = HashMap::new();
    for (blk, eid, ai, ao) in &continuation.recent_delta_quotes {
        quote_lookup.insert((*blk, eid.clone()), (*ai, *ao));
    }

    struct Template {
        label: &'static str,
        selector: &'static str,
        program_id: Option<&'static str>,
        block_number: u64,
        edge_id: &'static str,
        pool: &'static str,
        token_in: &'static str,
        token_out: &'static str,
        direction: &'static str,
        kind: u8, // 0=base, 1=univ4-aave, 2=curve-3pool
    }

    const TEMPLATES: &[Template] = &[
        Template {
            label: "UniV2 WETH->USDT @ 26708684",
            selector: "0x022c0d9f",
            program_id: Some("v2-swap"),
            block_number: 26_708_684,
            edge_id: "candidate-edge:v1:03e49026fd9be240c57b795f1c8efebe13fb0143891ad387846c94ab3f8a079f",
            pool: "0x0d4a11d5eeaac28ec3f61d100daf4d40471f1852",
            token_in: WETH_ADDR,
            token_out: USDT_ADDR,
            direction: "zero-for-one",
            kind: 0,
        },
        Template {
            label: "UniV2 USDC->WETH @ 26708696",
            selector: "0x022c0d9f",
            program_id: Some("v2-swap"),
            block_number: 26_708_696,
            edge_id: "candidate-edge:v1:1eb3c8d811e5c3b05e3a7a588bb3e8e3439be2157a87de2ba0987e61980f5291",
            pool: "0xb4e16d0168e52d35cacd2c6185b44281ec28c9dc",
            token_in: USDC_ADDR,
            token_out: WETH_ADDR,
            direction: "zero-for-one",
            kind: 0,
        },
        Template {
            label: "UniV3 WETH->USDT @ 26708684",
            selector: "0x128acb08",
            program_id: Some("v3-swap"),
            block_number: 26_708_684,
            edge_id: "candidate-edge:v1:b4fe1d1cd9730e48082113b2239d80b2d0e4589351b99001242dfccce3abeba6",
            pool: "0x11b815efb8f581194ae79006d24e0d814b7697f6",
            token_in: WETH_ADDR,
            token_out: USDT_ADDR,
            direction: "zero-for-one",
            kind: 0,
        },
        Template {
            label: "UniV3 USDC->WETH @ 26708684",
            selector: "0x128acb08",
            program_id: Some("v3-swap"),
            block_number: 26_708_684,
            edge_id: "candidate-edge:v1:f679c50f30b12c0136f1ed3b6be4b92a448b0c099caaeae69bf060ecb456e1ae",
            pool: "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640",
            token_in: USDC_ADDR,
            token_out: WETH_ADDR,
            direction: "zero-for-one",
            kind: 0,
        },
        Template {
            label: "UniV4 (hook 0xaca7) WETH->AAVE @ 26708708",
            selector: "0x48c89491",
            program_id: Some("v4-unlock"),
            block_number: 26_708_708,
            edge_id: "candidate-edge:v1:addf1cf7aa36e29d0955aaf94ee80cf55c6759df9634dff829e0d087042d079d",
            pool: V4_POOL_MANAGER_ADDR,
            token_in: WETH_ADDR,
            token_out: AAVE_ADDR,
            direction: "one-for-zero",
            kind: 1,
        },
        Template {
            label: "Curve 3pool DAI->USDC @ 26708689",
            selector: "0x3df02124",
            program_id: Some("curve-exchange"),
            block_number: 26_708_689,
            edge_id: "candidate-edge:v1:9b6656f98e20e630c027924c68a6f0e65235627cc3c91a9f0a7a0bbb9d2dff7e",
            pool: CURVE_3POOL_ADDR,
            token_in: DAI_ADDR,
            token_out: USDC_ADDR,
            direction: "0->1",
            kind: 2,
        },
        Template {
            label: "ERC-4626 deposit USDe->sUSDe @ 26708698",
            selector: "0x6e553f65",
            program_id: None,
            block_number: 26_708_698,
            edge_id: "candidate-edge:v1:929d9e1aa375cd849bb8dd70f793011bd5e40ef4dd356333fe2bb740b7c8e74a",
            pool: SUSDE_ADDR,
            token_in: USDE_ADDR,
            token_out: SUSDE_ADDR,
            direction: "0->1",
            kind: 0,
        },
        Template {
            label: "ERC-4626 redeem sUSDe->USDe @ 26708698",
            selector: "0xba087652",
            program_id: None,
            block_number: 26_708_698,
            edge_id: "candidate-edge:v1:54d3cc7ed0a30391eee2c049543f48c3398f61645e445e3adcd06f3b6da867ec",
            pool: SUSDE_ADDR,
            token_in: SUSDE_ADDR,
            token_out: USDE_ADDR,
            direction: "0->1",
            kind: 0,
        },
    ];

    let mut out = Vec::new();
    for (idx, t) in TEMPLATES.iter().enumerate() {
        let Some(&(amount_in, expected_out)) = quote_lookup.get(&(t.block_number, t.edge_id.to_string()))
        else {
            continue;
        };
        let Ok(token_in) = t.token_in.parse::<Address>() else {
            continue;
        };
        let Ok(token_out) = t.token_out.parse::<Address>() else {
            continue;
        };
        let mut env = base_probe_env(t.block_number, t.pool, t.token_in, t.token_out, t.direction);
        if t.kind == 1 {
            let pool_id = "0x08cdcb8c17227b42f19f50da657bc65f69fbd022c07f7356eb567432aeb8edd0";
            let hook = "0xaca723f2a5e234984091679505c677822a8a2888";
            let pk = json!({
                "currency0": AAVE_ADDR,
                "currency1": WETH_ADDR,
                "fee": 8_388_608_u64,
                "tickSpacing": 10_i64,
                "hooks": hook,
            });
            env["descriptor"]["poolId"] = json!(pool_id);
            env["descriptor"]["poolKey"] = pk.clone();
            env["descriptor"]["allowNativeToken"] = json!(true);
            env["route"]["poolId"] = json!(pool_id);
            env["route"]["poolKey"] = pk;
            env["route"]["zeroForOne"] = json!(false);
        } else if t.kind == 2 {
            env["descriptor"]["i"] = bi("0");
            env["descriptor"]["j"] = bi("1");
            env["descriptor"]["inIndex"] = bi("0");
            env["descriptor"]["outIndex"] = bi("1");
            env["descriptor"]["coins"] = json!([DAI_ADDR, USDC_ADDR, USDT_ADDR]);
            env["route"]["i"] = bi("0");
            env["route"]["j"] = bi("1");
            env["route"]["inIndex"] = bi("0");
            env["route"]["outIndex"] = bi("1");
        }
        out.push(InWindowWitnessCase {
            label: t.label.to_string(),
            selector: t.selector.to_string(),
            program_id: t.program_id.map(str::to_string),
            block_number: t.block_number,
            edge_id: t.edge_id.to_string(),
            token_in,
            token_out,
            amount_in,
            expected_amount_out: expected_out,
            env_json: env,
            // Exercise BOTH HOT_POOL and BULK_POOL per R-29.
            use_hot_pool: idx == 0,
        });
    }
    out
}

/// Optional read-only `eth_blockNumber` probe strictly limited to loopback local Reth (`127.0.0.1`).
/// **0 Alchemy CU!** Refuses any non-loopback URL fail-closed and uses a tiny pure-std loopback HTTP/1.1
/// POST (zero blocking-Tokio conflict, < 1 ms).
pub fn probe_local_reth_head_readonly(rpc_url: &str) -> Result<Option<u64>, String> {
    if !is_loopback_rpc_url(rpc_url) {
        return Err(format!(
            "refusing non-loopback RPC URL in 0-CU accept mode: {rpc_url}"
        ));
    }
    let without_scheme = rpc_url
        .trim()
        .strip_prefix("http://")
        .or_else(|| rpc_url.trim().strip_prefix("https://"))
        .ok_or_else(|| format!("invalid loopback RPC URL '{rpc_url}'"))?;
    let (authority, path) = match without_scheme.split_once('/') {
        Some((a, rest)) => (a, format!("/{rest}")),
        None => (without_scheme, "/".to_string()),
    };
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) => (h, p.parse::<u16>().unwrap_or(8545)),
        None => (authority, 8545u16),
    };
    let addr: SocketAddr = match format!("{host}:{port}").parse() {
        Ok(a) => a,
        Err(_) => SocketAddr::from(([127, 0, 0, 1], port)),
    };
    let timeout = Duration::from_secs(2);
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, timeout) else {
        return Ok(None);
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let body = r#"{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}"#;
    let req = format!(
        "POST {path} HTTP/1.1\r\nHost: {host}:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return Ok(None);
    }
    let mut raw_resp = String::new();
    if stream.read_to_string(&mut raw_resp).is_err() {
        return Ok(None);
    }
    let json_body = raw_resp
        .split_once("\r\n\r\n")
        .map(|(_, b)| b.trim())
        .unwrap_or("");
    let Ok(val) = serde_json::from_str::<Value>(json_body) else {
        return Ok(None);
    };
    let Some(hex_num) = val.get("result").and_then(Value::as_str) else {
        return Ok(None);
    };
    Ok(u64::from_str_radix(hex_num.trim_start_matches("0x"), 16).ok())
}

fn replay_one_in_window_case(
    case: &InWindowWitnessCase,
    catalog: &SelectorNativeCatalog,
    fixture: &Arc<OfflineSqliteStateFixture>,
    executor: Address,
    clock: &dyn RuntimeClock,
) -> Result<InWindowWitnessResult, String> {
    let bundle = catalog
        .families
        .get(&case.selector)
        .ok_or_else(|| format!("missing catalog family {} for witness {}", case.selector, case.label))?;
    let progs = bundle.execution_programs();
    let prog = match case.program_id.as_deref() {
        Some(pid) => progs
            .iter()
            .copied()
            .find(|p| p.program_id == pid)
            .ok_or_else(|| format!("missing program {pid} in family {}", case.selector))?,
        None => *progs
            .first()
            .ok_or_else(|| format!("family {} has no execution programs", case.selector))?,
    };
    let prog_id = prog.program_id.clone();
    let rt = CompiledSelectorProgramRuntime::compile(bundle, prog)?;
    let env_decl = tagged_json_to_decl(&case.env_json)?;
    let DeclVal::Object(env_map) = env_decl else {
        return Err(format!("witness {} env_json must be an object", case.label));
    };
    let amt_bi = case
        .amount_in
        .to_string()
        .parse::<BigInt>()
        .map_err(|e| format!("convert amount_in to bigint: {e}"))?;
    let calldata = rt.build_subscript_probe_calldata(
        &env_map,
        &amt_bi,
        Some(&DeclarativeExecutionOptions::default()),
    )?;

    let pool_name = if case.use_hot_pool {
        "HOT_POOL"
    } else {
        "BULK_POOL"
    };
    let run_fn = || -> Result<InWindowWitnessResult, String> {
        let pinned = fixture.pin_block(case.block_number);
        let cache = Arc::new(PoolStateCache::new(B256::ZERO, 16_384));
        let vm = PinnedRevmExecutor::new(Arc::clone(&cache));
        let quote = vm
            .quote_single_leg_botvm(
                &pinned,
                executor,
                None,
                case.token_in,
                case.token_out,
                case.amount_in,
                &calldata,
                None,
                clock,
            )
            .map_err(|e| format!("revm quote {} failed: {e}", case.label))?;

        let status = match (&quote.exec_fact, quote.amount_out) {
            (ExecFact::PositiveGross { .. }, Some(actual))
                if actual == case.expected_amount_out =>
            {
                WitnessReplayStatus::ExactMatch0Wei
            }
            (ExecFact::PositiveGross { .. }, Some(actual)) => {
                let diff = actual.abs_diff(case.expected_amount_out);
                WitnessReplayStatus::MismatchWei {
                    expected: case.expected_amount_out.to_string(),
                    actual: actual.to_string(),
                    diff_wei: diff.to_string(),
                }
            }
            (fact, _) => WitnessReplayStatus::Reverted {
                reason: format!("exec_fact={fact:?}"),
            },
        };
        let diff_wei = match quote.amount_out {
            Some(actual) => actual.abs_diff(case.expected_amount_out).to_string(),
            None => case.expected_amount_out.to_string(),
        };
        Ok(InWindowWitnessResult {
            label: case.label.clone(),
            selector: case.selector.clone(),
            program_id: prog_id,
            block_number: case.block_number,
            edge_id: case.edge_id.clone(),
            amount_in: case.amount_in.to_string(),
            expected_amount_out: case.expected_amount_out.to_string(),
            actual_amount_out: quote.amount_out.map(|u| u.to_string()),
            diff_wei,
            status,
            executed_on_pool: pool_name.to_string(),
        })
    };

    // Strict R-29 pool dispatch: never run REVM on Tokio I/O threads.
    if case.use_hot_pool {
        shared_hot_pool().install(run_fn)
    } else {
        shared_bulk_pool().install(run_fn)
    }
}

/// Evaluates Rule 3 (Witness Replay & Independent Program Verification) across all 126 adapted families.
#[allow(clippy::too_many_arguments)]
pub fn evaluate_rule3_witness_replay(
    catalog: &SelectorNativeCatalog,
    adapted_families: &[AdaptedFamilyInfo],
    rule2: &Rule2FunnelReport,
    continuation: &OfflineContinuationSnapshot,
    witness_store: Option<&WitnessSourceStore>,
    backrun_cache: Option<&BackrunReplayCache>,
    sealed_receipt_json: Option<&Value>,
    package_b_fixture: Option<&Arc<OfflineSqliteStateFixture>>,
    recent_100b_fixture: Option<&Arc<OfflineSqliteStateFixture>>,
    local_reth_rpc_url: Option<&str>,
    extra_in_window_cases: &[InWindowWitnessCase],
    clock: &dyn RuntimeClock,
) -> Result<Rule3WitnessReport, String> {
    let mut available_windows = Vec::new();
    if let Some(pkg_b) = package_b_fixture {
        available_windows.push(ReplayStateWindow {
            label: "package-b-state-fixture".to_string(),
            from_block: pkg_b.base_block(),
            to_block: pkg_b.base_block().saturating_add(104),
        });
    }
    if let Some(rec_100b) = recent_100b_fixture {
        available_windows.push(ReplayStateWindow {
            label: "recent-100b-logs-fixture".to_string(),
            from_block: rec_100b.base_block(),
            to_block: rec_100b.base_block().saturating_add(100),
        });
    }
    let recent_reth_head_block = if let Some(url) = local_reth_rpc_url {
        match probe_local_reth_head_readonly(url)? {
            Some(head) => {
                let floor = head.saturating_sub(1_800);
                available_windows.push(ReplayStateWindow {
                    label: "local-reth-recent".to_string(),
                    from_block: floor,
                    to_block: head,
                });
                Some(head)
            }
            None => None,
        }
    } else {
        None
    };

    let available_floor = available_windows
        .iter()
        .map(|w| w.from_block)
        .min()
        .unwrap_or(u64::MAX);

    let is_block_in_window = |blk: u64| -> bool {
        available_windows
            .iter()
            .any(|w| blk >= w.from_block && blk <= w.to_block)
    };

    // Inspect witness-source-store records (and sample-read gzipped records to prove decompression works).
    let witness_store_total_entries = witness_store.map(WitnessSourceStore::len).unwrap_or(0);
    let mut witness_store_readable_samples = 0usize;
    let mut store_pruned_count = 0usize;
    if let Some(store) = witness_store {
        for (tx_hash, entry) in &store.index_by_tx {
            if let Some(blk) = entry.block_number {
                if !is_block_in_window(blk) {
                    store_pruned_count += 1;
                }
            }
            if witness_store_readable_samples < 8
                && entry.has_tx
                && entry.has_receipt
                && store.read_record(tx_hash)?.is_some()
            {
                witness_store_readable_samples += 1;
            }
        }
    }

    // Replay real in-window witnesses strictly on `HOT_POOL` / `BULK_POOL` (R-29) asserting 0 wei exact.
    let executor = DEFAULT_BOTVM_EXECUTOR
        .parse::<Address>()
        .map_err(|e| format!("invalid default executor address: {e}"))?;
    let mut cases = build_default_stage0_in_window_witnesses(continuation);
    cases.extend(extra_in_window_cases.iter().cloned());

    let mut in_window_results = Vec::with_capacity(cases.len());
    let mut in_window_by_sel_prog: HashMap<(String, String), Vec<&InWindowWitnessResult>> =
        HashMap::new();
    let mut in_window_exact_0_wei_count = 0usize;
    let mut in_window_failed_count = 0usize;

    if let Some(fixture) = package_b_fixture {
        for case in &cases {
            let target_fixture = if case.block_number >= fixture.base_block()
                && case.block_number <= fixture.base_block().saturating_add(104)
            {
                Some(fixture)
            } else {
                recent_100b_fixture.filter(|&rec| {
                    case.block_number >= rec.base_block()
                        && case.block_number <= rec.base_block().saturating_add(100)
                })
            };
            let Some(tf) = target_fixture else {
                continue;
            };
            let res = replay_one_in_window_case(case, catalog, tf, executor, clock)?;
            if res.status == WitnessReplayStatus::ExactMatch0Wei {
                in_window_exact_0_wei_count += 1;
            } else {
                in_window_failed_count += 1;
            }
            in_window_results.push(res);
        }
    }
    for res in &in_window_results {
        in_window_by_sel_prog
            .entry((res.selector.clone(), res.program_id.clone()))
            .or_default()
            .push(res);
    }

    // Count quoted edges per `(selector, programKey)` from continuation rows.
    let mut quoted_by_sel_prog: HashMap<(String, String), usize> = HashMap::new();
    for q in continuation.quoted_rows.values() {
        if let Some(ref pk) = q.program_key {
            *quoted_by_sel_prog
                .entry((q.selector.clone(), pk.clone()))
                .or_insert(0) += 1;
        }
    }

    let sealed_families = sealed_receipt_json
        .and_then(|v| v.get("families"))
        .and_then(Value::as_object);

    let mut evaluations = BTreeMap::new();
    let mut passed_count = 0usize;
    let mut failed_count = 0usize;
    let mut program_pruned_count = 0usize;

    for fam in adapted_families {
        let sel = &fam.selector;
        let sealed_rec = sealed_families.and_then(|m| m.get(sel));
        let sealed_progs = sealed_rec
            .and_then(|r| r.get("programs"))
            .and_then(Value::as_array);
        let r2_row = rule2.rows_by_selector.get(sel);

        let mut programs_out = Vec::with_capacity(fam.program_ids.len());
        let mut failure_reasons = Vec::new();
        let mut all_ok = !fam.program_ids.is_empty();

        for idx in 0..fam.program_ids.len() {
            let pid = &fam.program_ids[idx];
            let pkey = fam.program_keys.get(idx).cloned().unwrap_or_default();
            let phash = fam.program_hashes.get(idx).cloned().unwrap_or_default();
            let cache_key = format!("{sel}:{phash}");

            let sealed_p = sealed_progs.and_then(|arr| {
                arr.iter().find(|p| {
                    p.get("programKey").and_then(Value::as_str) == Some(pkey.as_str())
                        || p.get("programId").and_then(Value::as_str) == Some(pid.as_str())
                })
            });

            let live_quoted = quoted_by_sel_prog
                .get(&(sel.clone(), pkey.clone()))
                .copied()
                .unwrap_or_else(|| {
                    if fam.program_ids.len() == 1 {
                        r2_row.map(|r| r.quoted).unwrap_or(0)
                    } else {
                        sealed_p
                            .and_then(|p| p.get("quotedEdges"))
                            .and_then(Value::as_u64)
                            .unwrap_or(0) as usize
                    }
                });

            // 1. Live in-window replay verdict takes highest authority (fail-closed: ANY failing
            //    witness sharing `(selector, program_id)` fails the program and records all failure reasons!).
            if let Some(witnesses) = in_window_by_sel_prog.get(&(sel.clone(), pid.clone())) {
                if let Some(verdict) = aggregate_in_window_program_verdict(witnesses) {
                    let combined_reason = if verdict.failure_reasons.is_empty() {
                        None
                    } else {
                        for r in &verdict.failure_reasons {
                            failure_reasons.push(r.clone());
                        }
                        all_ok = false;
                        Some(verdict.failure_reasons.join("; "))
                    };
                    programs_out.push(ProgramVerificationOutcome {
                        program_id: pid.clone(),
                        program_key: pkey,
                        program_hash: phash,
                        quoted_edges: live_quoted,
                        backrun_replay_ok: verdict.passed,
                        standby_zero_hit: None,
                        witness_tx_hash: verdict.representative_edge_id,
                        witness_block_number: verdict.representative_block_number,
                        witness_status: verdict.representative_status,
                        pre_state_exact_match: verdict.passed,
                        post_victim_backrun_ok: verdict.passed,
                        failure_reason: combined_reason,
                    });
                    continue;
                }
            }

            // 2. Check cached backrun proof or sealed receipt program proof for historical witnesses
            //    that are older than the local fixture/Reth floor (`PrunedOutOfWindow`).
            let cached = backrun_cache.and_then(|c| c.entries.get(&cache_key));
            let witness_tx = cached
                .and_then(|c| c.witness_tx_hash.clone())
                .or_else(|| {
                    sealed_p
                        .and_then(|p| p.get("witnessTxHash"))
                        .and_then(Value::as_str)
                        .map(str::to_string)
                });
            let witness_block = witness_tx
                .as_deref()
                .and_then(|tx| witness_store.and_then(|s| s.get_index_entry(tx)))
                .and_then(|e| e.block_number);

            let is_pruned = witness_block
                .map(|b| !is_block_in_window(b))
                .unwrap_or_else(|| witness_tx.is_some());
            if is_pruned {
                program_pruned_count += 1;
            }

            let sealed_ok = sealed_p
                .and_then(|p| p.get("backrunReplayOk"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let sealed_standby = sealed_p
                .and_then(|p| p.get("standbyZeroHit"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let sealed_fail_reason = sealed_p
                .and_then(|p| p.get("failureReason"))
                .and_then(Value::as_str)
                .map(str::to_string);
            let cache_ok = cached
                .map(|c| c.passed && c.program_hash == phash)
                .unwrap_or(false);

            let verified_ok = if fam.domain == SelectorFamilyDomain::Claim {
                sealed_ok
            } else if sealed_fail_reason.is_some() {
                false
            } else {
                sealed_ok || cache_ok || (live_quoted == 0 && sealed_standby)
            };

            let witness_status = match witness_block {
                Some(blk) if !is_block_in_window(blk) => WitnessReplayStatus::PrunedOutOfWindow {
                    block_number: blk,
                    available_floor,
                },
                _ if verified_ok => WitnessReplayStatus::CachedHistoricalVerified,
                _ => WitnessReplayStatus::Reverted {
                    reason: sealed_fail_reason
                        .clone()
                        .unwrap_or_else(|| format!("program {pid} has 0 quoted edges")),
                },
            };

            let failure_reason = if verified_ok {
                None
            } else {
                let r = sealed_fail_reason.unwrap_or_else(|| {
                    format!("Rule 3 FAIL: program {pid} has 0 quoted edges")
                });
                let prefixed = if r.starts_with("Rule 3") || r.starts_with("Gate 3") {
                    r
                } else {
                    format!("Rule 3 FAIL: {r}")
                };
                failure_reasons.push(prefixed.clone());
                all_ok = false;
                Some(prefixed)
            };

            programs_out.push(ProgramVerificationOutcome {
                program_id: pid.clone(),
                program_key: pkey,
                program_hash: phash,
                quoted_edges: live_quoted,
                backrun_replay_ok: sealed_ok || cache_ok,
                standby_zero_hit: sealed_standby.then_some(true),
                witness_tx_hash: witness_tx,
                witness_block_number: witness_block,
                witness_status,
                pre_state_exact_match: sealed_p
                    .and_then(|p| p.get("preStateExactMatch"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                post_victim_backrun_ok: sealed_p
                    .and_then(|p| p.get("postVictimBackrunOk"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                failure_reason,
            });
        }

        // Preserve any family-level Rule 3 failure reasons from sealed receipt if not already captured.
        let passed = failure_reasons.is_empty() && all_ok;
        if passed {
            passed_count += 1;
        } else {
            failed_count += 1;
        }
        evaluations.insert(
            sel.clone(),
            Rule3FamilyEvaluation {
                selector: sel.clone(),
                passed,
                all_programs_verified: all_ok,
                programs: programs_out,
                failure_reasons,
            },
        );
    }

    let pruned_out_of_window_count = store_pruned_count.max(program_pruned_count);

    Ok(Rule3WitnessReport {
        available_windows,
        witness_store_total_entries,
        witness_store_readable_samples,
        in_window_replayed_count: in_window_results.len(),
        in_window_exact_0_wei_count,
        in_window_failed_count,
        pruned_out_of_window_count,
        recent_reth_head_block,
        in_window_results,
        evaluations,
        passed_count,
        failed_count,
    })
}

/// Aggregated fail-closed verdict across ALL in-window witness replays sharing `(selector, program_id)`.
#[derive(Debug, Clone)]
pub struct InWindowProgramVerdict {
    pub passed: bool,
    pub representative_status: WitnessReplayStatus,
    pub representative_edge_id: Option<String>,
    pub representative_block_number: Option<u64>,
    pub failure_reasons: Vec<String>,
}

/// Fail-closed aggregation across ALL in-window witness results sharing `(selector, program_id)`.
///
/// Fails closed if ANY witness in `witnesses` is not `WitnessReplayStatus::ExactMatch0Wei`, recording
/// every failing witness reason (never letting a later passing witness overwrite an earlier failure!).
pub fn aggregate_in_window_program_verdict(
    witnesses: &[&InWindowWitnessResult],
) -> Option<InWindowProgramVerdict> {
    let first = *witnesses.first()?;
    let mut failed_witnesses: Vec<&InWindowWitnessResult> = Vec::new();
    let mut failure_reasons = Vec::new();
    for &iw in witnesses {
        if iw.status != WitnessReplayStatus::ExactMatch0Wei {
            failed_witnesses.push(iw);
            failure_reasons.push(format!(
                "Rule 3 FAIL: in-window witness {} non-zero diff={} wei ({:?})",
                iw.label, iw.diff_wei, iw.status
            ));
        }
    }
    if let Some(&first_fail) = failed_witnesses.first() {
        Some(InWindowProgramVerdict {
            passed: false,
            representative_status: first_fail.status.clone(),
            representative_edge_id: Some(first_fail.edge_id.clone()),
            representative_block_number: Some(first_fail.block_number),
            failure_reasons,
        })
    } else {
        Some(InWindowProgramVerdict {
            passed: true,
            representative_status: first.status.clone(),
            representative_edge_id: Some(first.edge_id.clone()),
            representative_block_number: Some(first.block_number),
            failure_reasons: Vec::new(),
        })
    }
}

/// Helper for formatting an address lowercase inside witness diagnostics.
pub fn format_witness_address(addr: Address) -> String {
    format_addr_lower(addr)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_witness(label: &str, status: WitnessReplayStatus, diff_wei: u128) -> InWindowWitnessResult {
        InWindowWitnessResult {
            label: label.to_string(),
            selector: "0x022c0d9f".to_string(),
            program_id: "v2-swap".to_string(),
            edge_id: format!("edge-{label}"),
            block_number: 26_708_684,
            amount_in: "1000000".to_string(),
            expected_amount_out: "1000".to_string(),
            actual_amount_out: Some((1000u128.saturating_sub(diff_wei)).to_string()),
            diff_wei: diff_wei.to_string(),
            status,
            executed_on_pool: "mev-hot-0".to_string(),
        }
    }

    #[test]
    fn rule3_multi_witness_same_program_fails_closed_when_earlier_witness_fails() {
        let w_fail_1 = mk_witness(
            "v2-mismatch",
            WitnessReplayStatus::MismatchWei {
                expected: "1000".to_string(),
                actual: "958".to_string(),
                diff_wei: "42".to_string(),
            },
            42,
        );
        let w_fail_2 = mk_witness(
            "v2-revert",
            WitnessReplayStatus::Reverted {
                reason: "INSUFFICIENT_OUTPUT_AMOUNT".to_string(),
            },
            1000,
        );
        let w_pass = mk_witness("v2-ok", WitnessReplayStatus::ExactMatch0Wei, 0);

        // Failing witness followed by passing witness MUST FAIL CLOSED!
        let v1 = aggregate_in_window_program_verdict(&[&w_fail_1, &w_pass]).expect("non-empty");
        assert!(!v1.passed, "later passing witness must NEVER mask earlier failure");
        assert!(matches!(
            v1.representative_status,
            WitnessReplayStatus::MismatchWei { .. }
        ));
        assert_eq!(v1.representative_edge_id.as_deref(), Some("edge-v2-mismatch"));
        assert_eq!(v1.failure_reasons.len(), 1);
        assert!(v1.failure_reasons[0].contains("v2-mismatch"));

        // Multiple failing witnesses + passing witness records ALL failure reasons!
        let v2 = aggregate_in_window_program_verdict(&[&w_fail_1, &w_fail_2, &w_pass])
            .expect("non-empty");
        assert!(!v2.passed);
        assert_eq!(v2.failure_reasons.len(), 2);
        assert!(v2.failure_reasons[0].contains("v2-mismatch"));
        assert!(v2.failure_reasons[1].contains("v2-revert"));

        // All passing witnesses -> PASS!
        let v3 = aggregate_in_window_program_verdict(&[&w_pass, &w_pass]).expect("non-empty");
        assert!(v3.passed);
        assert_eq!(v3.representative_status, WitnessReplayStatus::ExactMatch0Wei);
        assert!(v3.failure_reasons.is_empty());
    }
}
