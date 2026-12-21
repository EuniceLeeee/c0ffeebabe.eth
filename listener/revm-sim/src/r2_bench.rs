use std::{
    collections::HashMap,
    fmt,
    path::Path,
    sync::Arc,
    time::Instant,
};

use anyhow::{Context as AnyhowContext, Result, anyhow, bail};
use revm::{
    DatabaseCommit, ExecuteEvm, MainBuilder, MainContext,
    bytecode::Bytecode,
    context::{BlockEnv, Context, TxEnv},
    context_interface::{
        block::BlobExcessGasAndPrice,
        result::{EVMError, ExecutionResult},
    },
    database::{AccountState, CacheDB},
    database_interface::{DBErrorMarker, DatabaseRef},
    primitives::{Address, B256, Bytes, U256, hardfork::SpecId, keccak256},
    state::AccountInfo,
};
use serde::{Deserialize, Serialize};

use crate::{
    MainnetProfile, mainnet_profile, parse_address, parse_b256, parse_hex_bytes, parse_u256,
    pinned_blob_price,
};

#[derive(Debug, Clone)]
pub(crate) enum BenchDbError {
    AccountMiss(Address),
    CodeMiss(B256),
    StorageMiss(Address, U256),
    BlockHashMiss(u64),
}

impl fmt::Display for BenchDbError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::AccountMiss(a) => write!(f, "cache-only account miss: {a:#x}"),
            Self::CodeMiss(h) => write!(f, "cache-only code miss: {h:#x}"),
            Self::StorageMiss(a, s) => write!(f, "cache-only storage miss: {a:#x}:{s:#066x}"),
            Self::BlockHashMiss(n) => write!(f, "cache-only blockhash miss: {n}"),
        }
    }
}

impl std::error::Error for BenchDbError {}
impl DBErrorMarker for BenchDbError {}

/// Immutable per-block canonical base state shared across worker threads via `Arc`
/// with zero locking and zero network/RPC handles.
#[derive(Debug, Default)]
struct BenchBaseCache {
    accounts: HashMap<Address, Option<AccountInfo>>,
    codes_by_hash: HashMap<B256, Bytecode>,
    storage: HashMap<(Address, U256), U256>,
    block_hashes: HashMap<u64, B256>,
}

#[derive(Debug, Clone)]
struct CacheOnlyDb {
    base: Arc<BenchBaseCache>,
}

impl DatabaseRef for CacheOnlyDb {
    type Error = BenchDbError;

    fn basic_ref(&self, address: Address) -> Result<Option<AccountInfo>, Self::Error> {
        self.base
            .accounts
            .get(&address)
            .cloned()
            .ok_or(BenchDbError::AccountMiss(address))
    }

    fn code_by_hash_ref(&self, code_hash: B256) -> Result<Bytecode, Self::Error> {
        self.base
            .codes_by_hash
            .get(&code_hash)
            .cloned()
            .ok_or(BenchDbError::CodeMiss(code_hash))
    }

    fn storage_ref(&self, address: Address, index: U256) -> Result<U256, Self::Error> {
        self.base
            .storage
            .get(&(address, index))
            .copied()
            .ok_or(BenchDbError::StorageMiss(address, index))
    }

    fn block_hash_ref(&self, number: u64) -> Result<B256, Self::Error> {
        self.base
            .block_hashes
            .get(&number)
            .copied()
            .ok_or(BenchDbError::BlockHashMiss(number))
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BenchFixture {
    target_env: BenchTargetEnv,
    #[serde(default)]
    base_accounts: Vec<BenchBaseAccount>,
    #[serde(default)]
    base_storage: Vec<BenchStorageEntry>,
    #[serde(default)]
    base_block_hashes: HashMap<String, String>,
    #[serde(default)]
    code_bundles: HashMap<String, String>,
    envelopes: Vec<BenchEnvelope>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BenchTargetEnv {
    number: u64,
    timestamp: u64,
    gas_limit: u64,
    base_fee_per_gas: u64,
    fee_recipient: String,
    #[serde(default)]
    prevrandao: Option<String>,
    #[serde(default)]
    excess_blob_gas: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BenchBaseAccount {
    address: String,
    #[serde(default)]
    exists: Option<bool>,
    #[serde(default)]
    balance: Option<String>,
    #[serde(default)]
    nonce: Option<u64>,
    #[serde(default)]
    code: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BenchStorageEntry {
    address: String,
    slot: String,
    value: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BenchAccountOverride {
    address: String,
    #[serde(default)]
    balance: Option<String>,
    #[serde(default)]
    nonce: Option<u64>,
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    code_bundle_id: Option<String>,
    #[serde(default)]
    state_diff: Vec<(String, String)>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BenchCall {
    from: String,
    to: String,
    data: String,
    #[serde(default)]
    value: Option<String>,
    gas_limit: u64,
    #[serde(default)]
    gas_price: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BenchEnvelope {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    state_overrides: Vec<BenchAccountOverride>,
    calls: Vec<BenchCall>,
}

struct ParsedOverride {
    address: Address,
    balance: Option<U256>,
    nonce: Option<u64>,
    code: Option<Bytecode>,
    state_diff: Vec<(U256, U256)>,
}

struct ParsedCall {
    from: Address,
    to: Address,
    data: Bytes,
    value: U256,
    gas_limit: u64,
    gas_price: u128,
}

struct ParsedEnvelope {
    id: String,
    overrides: Vec<ParsedOverride>,
    calls: Vec<ParsedCall>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CallOutcome {
    status: String,
    gas_used: String,
    return_data: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct EnvelopeOutcome {
    id: String,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    cache_miss: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    evm_error: Option<String>,
    calls: Vec<CallOutcome>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ThreadBenchSummary {
    threads: usize,
    iterations: usize,
    envelopes: usize,
    total_calls: usize,
    p50_ms: f64,
    p90_ms: f64,
    p95_ms: f64,
    p99_ms: f64,
    min_ms: f64,
    max_ms: f64,
    calls_ok: usize,
    calls_reverted: usize,
    cache_misses: usize,
    evm_errors: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BenchReport {
    mode: String,
    spec: String,
    json_parse_ms: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    outcomes: Option<Vec<EnvelopeOutcome>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    summaries: Option<Vec<ThreadBenchSummary>>,
}

fn build_block_env(env: &BenchTargetEnv) -> Result<(BlockEnv, MainnetProfile)> {
    let profile = mainnet_profile(env.timestamp)?;
    let mut block = BlockEnv::default();
    block.number = U256::from(env.number);
    block.timestamp = U256::from(env.timestamp);
    block.gas_limit = env.gas_limit;
    block.basefee = env.base_fee_per_gas;
    block.beneficiary = parse_address(&env.fee_recipient)?;
    block.prevrandao = match &env.prevrandao {
        Some(raw) => Some(parse_b256(raw)?),
        None => Some(B256::ZERO),
    };
    block.blob_excess_gas_and_price = Some(BlobExcessGasAndPrice {
        excess_blob_gas: env.excess_blob_gas,
        blob_gasprice: pinned_blob_price(env.excess_blob_gas, profile.blob_fraction)?,
    });
    Ok((block, profile))
}

fn parse_fixture(fixture: BenchFixture) -> Result<(Arc<BenchBaseCache>, BlockEnv, MainnetProfile, Vec<ParsedEnvelope>)> {
    let (block_env, profile) = build_block_env(&fixture.target_env)?;
    let mut base = BenchBaseCache::default();

    let mut bundles: HashMap<String, Bytecode> = HashMap::new();
    for (id, hex_code) in &fixture.code_bundles {
        let bytes = parse_hex_bytes(hex_code)?;
        bundles.insert(id.clone(), Bytecode::new_raw(Bytes::from(bytes)));
    }

    for acc in &fixture.base_accounts {
        let addr = parse_address(&acc.address)?;
        if acc.exists == Some(false) {
            base.accounts.insert(addr, None);
            continue;
        }
        let balance = match &acc.balance {
            Some(v) => parse_u256(v).map_err(|e| anyhow!(e.to_string()))?,
            None => U256::ZERO,
        };
        let nonce = acc.nonce.unwrap_or(0);
        let code = match &acc.code {
            Some(hex_code) => {
                let bytes = parse_hex_bytes(hex_code)?;
                if bytes.is_empty() {
                    None
                } else {
                    Some(Bytecode::new_raw(Bytes::from(bytes)))
                }
            }
            None => None,
        };
        if balance.is_zero() && nonce == 0 && code.is_none() && acc.exists != Some(true) {
            base.accounts.insert(addr, None);
        } else {
            let mut info = AccountInfo::default().with_balance(balance).with_nonce(nonce);
            if let Some(bc) = code {
                let hash = keccak256(bc.original_byte_slice());
                info = info.with_code(bc.clone());
                base.codes_by_hash.insert(hash, bc);
            }
            base.accounts.insert(addr, Some(info));
        }
    }

    for entry in &fixture.base_storage {
        let addr = parse_address(&entry.address)?;
        let slot = parse_u256(&entry.slot).map_err(|e| anyhow!(e.to_string()))?;
        let value = parse_u256(&entry.value).map_err(|e| anyhow!(e.to_string()))?;
        base.storage.insert((addr, slot), value);
    }

    for (num_str, hash_str) in &fixture.base_block_hashes {
        let num = num_str
            .parse::<u64>()
            .with_context(|| format!("invalid baseBlockHashes key {num_str}"))?;
        base.block_hashes.insert(num, parse_b256(hash_str)?);
    }

    let mut envelopes = Vec::with_capacity(fixture.envelopes.len());
    for (idx, env) in fixture.envelopes.into_iter().enumerate() {
        let mut overrides = Vec::with_capacity(env.state_overrides.len());
        for ov in env.state_overrides {
            let address = parse_address(&ov.address)?;
            let balance = ov
                .balance
                .as_deref()
                .map(|v| parse_u256(v).map_err(|e| anyhow!(e.to_string())))
                .transpose()?;
            let code = match (ov.code, ov.code_bundle_id) {
                (Some(_), Some(_)) => bail!("override for {address:#x} sets both code and codeBundleId"),
                (Some(hex_code), None) => {
                    let bytes = parse_hex_bytes(&hex_code)?;
                    Some(Bytecode::new_raw(Bytes::from(bytes)))
                }
                (None, Some(bid)) => Some(
                    bundles
                        .get(&bid)
                        .cloned()
                        .ok_or_else(|| anyhow!("unknown codeBundleId {bid}"))?,
                ),
                (None, None) => None,
            };
            let mut state_diff = Vec::with_capacity(ov.state_diff.len());
            for (slot_hex, val_hex) in ov.state_diff {
                let slot = parse_u256(&slot_hex).map_err(|e| anyhow!(e.to_string()))?;
                let val = parse_u256(&val_hex).map_err(|e| anyhow!(e.to_string()))?;
                state_diff.push((slot, val));
            }
            overrides.push(ParsedOverride {
                address,
                balance,
                nonce: ov.nonce,
                code,
                state_diff,
            });
        }
        let mut calls = Vec::with_capacity(env.calls.len());
        for call in env.calls {
            let value = match call.value.as_deref() {
                Some(v) => parse_u256(v).map_err(|e| anyhow!(e.to_string()))?,
                None => U256::ZERO,
            };
            calls.push(ParsedCall {
                from: parse_address(&call.from)?,
                to: parse_address(&call.to)?,
                data: Bytes::from(parse_hex_bytes(&call.data)?),
                value,
                gas_limit: call.gas_limit,
                gas_price: u128::from(call.gas_price.unwrap_or(block_env.basefee)),
            });
        }
        envelopes.push(ParsedEnvelope {
            id: env.id.unwrap_or_else(|| format!("env-{idx}")),
            overrides,
            calls,
        });
    }

    Ok((Arc::new(base), block_env, profile, envelopes))
}

fn apply_overrides(db: &mut CacheDB<CacheOnlyDb>, overrides: &[ParsedOverride]) -> Result<(), BenchDbError> {
    for ov in overrides {
        let needs_base_account =
            ov.balance.is_none() || ov.nonce.is_none() || ov.code.is_none();
        let mut info = if needs_base_account {
            // Fail closed on missing base account even when `ov.code` is set:
            // synthetic accounts must either declare `exists: false` in `baseAccounts`
            // or supply all three account fields (`balance`, `nonce`, `code`).
            db.db.basic_ref(ov.address)?.unwrap_or_default()
        } else {
            AccountInfo::default()
        };
        if let Some(bal) = ov.balance {
            info.balance = bal;
        }
        if let Some(nonce) = ov.nonce {
            info.nonce = nonce;
        }
        if let Some(code) = &ov.code {
            info = info.with_code(code.clone());
        }
        db.insert_account_info(ov.address, info);
        if let Some(acc) = db.cache.accounts.get_mut(&ov.address) {
            acc.account_state = AccountState::Touched;
            for &(slot, val) in &ov.state_diff {
                acc.storage.insert(slot, val);
            }
        }
    }
    Ok(())
}

fn run_envelope_cache_only(
    base: &Arc<BenchBaseCache>,
    block_env: &BlockEnv,
    profile: MainnetProfile,
    env: &ParsedEnvelope,
) -> EnvelopeOutcome {
    let mut db = CacheDB::new(CacheOnlyDb {
        base: Arc::clone(base),
    });
    if let Err(miss) = apply_overrides(&mut db, &env.overrides) {
        return EnvelopeOutcome {
            id: env.id.clone(),
            ok: false,
            cache_miss: Some(miss.to_string()),
            evm_error: None,
            calls: Vec::new(),
        };
    }

    let mut outcomes = Vec::with_capacity(env.calls.len());
    for call in &env.calls {
        // Legacy tx semantics (`tx_type = 0`, `gas_priority_fee = None`) preserve exact
        // explicit `GASPRICE` and `CALLVALUE` as passed in the fixture call.
        let tx = TxEnv::builder()
            .tx_type(Some(0))
            .caller(call.from)
            .to(call.to)
            .gas_limit(call.gas_limit)
            .gas_price(call.gas_price)
            .gas_priority_fee(None)
            .value(call.value)
            .data(call.data.clone())
            .chain_id(Some(1))
            .build_fill();

        let ctx = Context::mainnet()
            .modify_cfg_chained(|cfg| {
                cfg.set_spec_and_mainnet_gas_params(profile.spec);
                cfg.blob_base_fee_update_fraction = Some(profile.blob_fraction);
                cfg.max_blobs_per_tx = Some(if profile.spec == SpecId::OSAKA { 6 } else { 9 });
                // Match eth_simulateV1 (`validation: false`) where `owner` holds injected `ownerProbeCode`.
                cfg.disable_eip3607 = true;
                cfg.disable_nonce_check = true;
                cfg.tx_chain_id_check = false;
            })
            .with_block(block_env.clone())
            .with_db(&mut db);
        let mut evm = ctx.build_mainnet();
        match evm.transact(tx) {
            Ok(res_and_state) => {
                let gas_used = res_and_state.result.tx_gas_used();
                let outcome = match &res_and_state.result {
                    ExecutionResult::Success { output, .. } => CallOutcome {
                        status: "0x1".to_string(),
                        gas_used: format!("{gas_used:#x}"),
                        return_data: format!("0x{}", hex::encode(output.data().as_ref())),
                        error: None,
                    },
                    ExecutionResult::Revert { output, .. } => CallOutcome {
                        status: "0x0".to_string(),
                        gas_used: format!("{gas_used:#x}"),
                        return_data: format!("0x{}", hex::encode(output.as_ref())),
                        error: Some("revert".to_string()),
                    },
                    ExecutionResult::Halt { reason, .. } => CallOutcome {
                        status: "0x0".to_string(),
                        gas_used: format!("{gas_used:#x}"),
                        return_data: "0x".to_string(),
                        error: Some(format!("halt: {reason:?}")),
                    },
                };
                db.commit(res_and_state.state);
                outcomes.push(outcome);
            }
            Err(EVMError::Database(miss)) => {
                return EnvelopeOutcome {
                    id: env.id.clone(),
                    ok: false,
                    cache_miss: Some(miss.to_string()),
                    evm_error: None,
                    calls: outcomes,
                };
            }
            Err(err) => {
                // Transaction validation / non-DB EVM error: fail the envelope immediately
                // instead of pretending it reverted on-chain and continuing later calls.
                return EnvelopeOutcome {
                    id: env.id.clone(),
                    ok: false,
                    cache_miss: None,
                    evm_error: Some(format!("evm-error: {err}")),
                    calls: outcomes,
                };
            }
        }
    }

    EnvelopeOutcome {
        id: env.id.clone(),
        ok: true,
        cache_miss: None,
        evm_error: None,
        calls: outcomes,
    }
}

fn run_envelopes_with_threads(
    base: &Arc<BenchBaseCache>,
    block_env: &BlockEnv,
    profile: MainnetProfile,
    envelopes: &[ParsedEnvelope],
    threads: usize,
) -> Vec<EnvelopeOutcome> {
    let workers = threads.max(1).min(envelopes.len().max(1));
    if workers <= 1 || envelopes.len() <= 1 {
        return envelopes
            .iter()
            .map(|e| run_envelope_cache_only(base, block_env, profile, e))
            .collect();
    }

    let chunk_size = envelopes.len().div_ceil(workers);
    let mut results: Vec<Vec<EnvelopeOutcome>> = Vec::with_capacity(workers);
    std::thread::scope(|scope| {
        let mut handles = Vec::new();
        for chunk in envelopes.chunks(chunk_size) {
            handles.push(scope.spawn(move || {
                chunk
                    .iter()
                    .map(|e| run_envelope_cache_only(base, block_env, profile, e))
                    .collect::<Vec<_>>()
            }));
        }
        for handle in handles {
            results.push(handle.join().expect("bench worker panicked"));
        }
    });
    results.into_iter().flatten().collect()
}

fn percentile(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = ((sorted.len() as f64 - 1.0) * p).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

pub(crate) fn run_bench_r2(
    input: &Path,
    mode: &str,
    threads_csv: &str,
    iterations: usize,
) -> Result<()> {
    let raw = std::fs::read_to_string(input)
        .with_context(|| format!("failed to read bench fixture {}", input.display()))?;
    let parse_start = Instant::now();
    let fixture: BenchFixture =
        serde_json::from_str(&raw).context("failed to parse r2 bench fixture JSON")?;
    let (base, block_env, profile, envelopes) = parse_fixture(fixture)?;
    let json_parse_ms = parse_start.elapsed().as_secs_f64() * 1000.0;

    let spec_name = format!("{:?}", profile.spec);

    if mode == "run-once" {
        let thread_count = threads_csv
            .split(',')
            .next()
            .and_then(|s| s.trim().parse::<usize>().ok())
            .unwrap_or(1);
        let outcomes = run_envelopes_with_threads(&base, &block_env, profile, &envelopes, thread_count);
        let report = BenchReport {
            mode: "run-once".to_string(),
            spec: spec_name,
            json_parse_ms,
            outcomes: Some(outcomes),
            summaries: None,
        };
        println!("{}", serde_json::to_string(&report)?);
        return Ok(());
    }

    let thread_counts: Vec<usize> = threads_csv
        .split(',')
        .filter_map(|s| s.trim().parse::<usize>().ok())
        .filter(|&n| n >= 1)
        .collect();
    if thread_counts.is_empty() {
        bail!("invalid --threads list: {threads_csv}");
    }
    let iters = iterations.max(1);
    let total_calls: usize = envelopes.iter().map(|e| e.calls.len()).sum();
    let mut summaries = Vec::with_capacity(thread_counts.len());

    for threads in thread_counts {
        // Warmup iteration excluded from latency distribution.
        let _ = run_envelopes_with_threads(&base, &block_env, profile, &envelopes, threads);
        let mut samples = Vec::with_capacity(iters);
        let mut calls_ok = 0usize;
        let mut calls_reverted = 0usize;
        let mut cache_misses = 0usize;
        let mut evm_errors = 0usize;
        for _ in 0..iters {
            let t0 = Instant::now();
            let out = run_envelopes_with_threads(&base, &block_env, profile, &envelopes, threads);
            samples.push(t0.elapsed().as_secs_f64() * 1000.0);
            calls_ok = 0;
            calls_reverted = 0;
            cache_misses = 0;
            evm_errors = 0;
            for env_out in &out {
                if env_out.cache_miss.is_some() {
                    cache_misses += 1;
                }
                if env_out.evm_error.is_some() {
                    evm_errors += 1;
                }
                for c in &env_out.calls {
                    if c.status == "0x1" {
                        calls_ok += 1;
                    } else {
                        calls_reverted += 1;
                    }
                }
            }
        }
        samples.sort_by(|a, b| a.total_cmp(b));
        summaries.push(ThreadBenchSummary {
            threads,
            iterations: iters,
            envelopes: envelopes.len(),
            total_calls,
            p50_ms: percentile(&samples, 0.50),
            p90_ms: percentile(&samples, 0.90),
            p95_ms: percentile(&samples, 0.95),
            p99_ms: percentile(&samples, 0.99),
            min_ms: samples.first().copied().unwrap_or(0.0),
            max_ms: samples.last().copied().unwrap_or(0.0),
            calls_ok,
            calls_reverted,
            cache_misses,
            evm_errors,
        });
    }

    let report = BenchReport {
        mode: "bench".to_string(),
        spec: spec_name,
        json_parse_ms,
        outcomes: None,
        summaries: Some(summaries),
    };
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(())
}
