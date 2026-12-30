//! Loopback Reth JSON-RPC implementation of [`mev_revm::HistoricalStateReader`] (`StateAt(N-1)`).
//!
//! Serves historical point-in-time Ethereum state reads (`eth_getTransactionCount`,
//! `eth_getBalance`, `eth_getCode`, `eth_getStorageAt`, `eth_getBlockByHash`,
//! `eth_getBlockByNumber`) strictly against a local loopback Reth node (`http://127.0.0.1:8545`
//! by default, zero Alchemy CU).
//!
//! Thread-safety & runtime discipline:
//! - `#![forbid(unsafe_code)]`
//! - Reuses persistent HTTP/1.1 keep-alive `TCP_NODELAY` [`GzipJsonRpcClient`] connections.
//! - Executes async `reqwest` I/O on a dedicated background Tokio runtime (`mev-hist-rpc-io`)
//!   bridged via bounded `std::sync::mpsc::sync_channel(1)` (with `tokio::task::block_in_place`
//!   when called from a multi-thread Tokio worker), so calling from `HOT_POOL`, `BULK_POOL`,
//!   rayon workers, current-thread Tokio tests, or multi-thread Tokio runtimes NEVER panics!
//! - Uses EIP-1898 `{"blockHash": "0x..."}` selectors whenever `block_hash != B256::ZERO` so
//!   reads are cryptographically pinned to the exact canonical block hash, and batches
//!   `[eth_getTransactionCount, eth_getBalance, eth_getCode]` into a single HTTP roundtrip per
//!   account read (populating `StateDb`'s immutable bytecode cache with zero extra RPCs).

#![forbid(unsafe_code)]

use std::collections::HashMap;
use std::fmt;
use std::sync::{Arc, OnceLock, RwLock};
use std::time::Duration;

use alloy_primitives::{Address, Bytes, B256, U256};
use mev_contracts::BlockHeaderSummary;
use mev_revm::{HistoricalAccountState, HistoricalStateReader};
use serde_json::{json, Value};

use super::rpc_utils::{is_loopback_rpc_url, GzipJsonRpcClient, GzipRpcConfig};

/// Default local Reth HTTP JSON-RPC endpoint.
pub const DEFAULT_LOOPBACK_RETH_RPC_URL: &str = "http://127.0.0.1:8545";

/// Default per-RPC timeout for loopback Reth historical state queries.
pub const DEFAULT_HISTORICAL_RPC_TIMEOUT: Duration = Duration::from_secs(10);

const MAX_CACHED_BLOCK_HEADERS: usize = 16_384;

/// Dedicated background Tokio runtime isolating loopback historical JSON-RPC HTTP I/O from caller
/// runtimes (safe to call from rayon / `FlatComputePool` / `current_thread` / `multi_thread`!).
fn dedicated_historical_rpc_runtime() -> Result<&'static tokio::runtime::Runtime, String> {
    static RT: OnceLock<Result<tokio::runtime::Runtime, String>> = OnceLock::new();
    match RT.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(4)
            .thread_name("mev-hist-rpc-io")
            .enable_all()
            .build()
            .map_err(|e| format!("build mev-hist-rpc-io runtime: {e}"))
    }) {
        Ok(rt) => Ok(rt),
        Err(err) => Err(err.clone()),
    }
}

fn parse_hex_u64(raw: &str, label: &str) -> Result<u64, String> {
    let trimmed = raw.trim();
    let hex_body = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .ok_or_else(|| format!("{label}: missing 0x prefix in '{trimmed}'"))?;
    if hex_body.is_empty() {
        return Ok(0);
    }
    u64::from_str_radix(hex_body, 16)
        .map_err(|e| format!("{label}: invalid u64 hex '{trimmed}': {e}"))
}

fn parse_hex_u256(raw: &str, label: &str) -> Result<U256, String> {
    let trimmed = raw.trim();
    let hex_body = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .ok_or_else(|| format!("{label}: missing 0x prefix in '{trimmed}'"))?;
    if hex_body.is_empty() {
        return Ok(U256::ZERO);
    }
    U256::from_str_radix(hex_body, 16)
        .map_err(|e| format!("{label}: invalid U256 hex '{trimmed}': {e}"))
}

fn parse_hex_b256(raw: &str, label: &str) -> Result<B256, String> {
    let trimmed = raw.trim();
    trimmed
        .parse::<B256>()
        .map_err(|e| format!("{label}: invalid B256 hex '{trimmed}': {e}"))
}

fn parse_hex_bytes(raw: &str, label: &str) -> Result<Bytes, String> {
    let trimmed = raw.trim();
    let hex_body = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .ok_or_else(|| format!("{label}: missing 0x prefix in '{trimmed}'"))?;
    if hex_body.is_empty() {
        return Ok(Bytes::new());
    }
    hex::decode(hex_body)
        .map(Bytes::from)
        .map_err(|e| format!("{label}: invalid hex bytes: {e}"))
}

#[inline]
fn build_block_selector(block_number: u64, block_hash: B256) -> Value {
    if !block_hash.is_zero() {
        json!({ "blockHash": format!("{block_hash:#x}") })
    } else {
        json!(format!("0x{block_number:x}"))
    }
}

fn extract_rpc_result<'a>(resp: &'a Value, method: &str) -> Result<&'a Value, String> {
    if let Some(err) = resp.get("error").filter(|v| !v.is_null()) {
        return Err(format!("{method} RPC error: {err}"));
    }
    resp.get("result")
        .ok_or_else(|| format!("{method} RPC response missing 'result' field"))
}

/// Local loopback Reth JSON-RPC implementation of [`mev_revm::HistoricalStateReader`].
///
/// Rejects non-loopback RPC URLs fail-closed (preserving the 0 Alchemy CU invariant).
#[derive(Clone)]
pub struct LoopbackRethHistoricalStateReader {
    client: GzipJsonRpcClient,
    timeout: Duration,
    block_num_by_hash: Arc<RwLock<HashMap<B256, u64>>>,
    block_hash_by_num: Arc<RwLock<HashMap<u64, B256>>>,
}

impl fmt::Debug for LoopbackRethHistoricalStateReader {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LoopbackRethHistoricalStateReader")
            .field("url", &self.client.url())
            .field("timeout", &self.timeout)
            .finish()
    }
}

impl LoopbackRethHistoricalStateReader {
    /// Creates a loopback Reth historical state reader targeting `url` (e.g. `http://127.0.0.1:8545`).
    ///
    /// Fails closed if `url` is not a loopback address (`127.0.0.1`, `localhost`, `[::1]`).
    pub fn new(url: impl Into<String>) -> Result<Self, String> {
        let url_str = url.into();
        let trimmed = url_str.trim();
        if trimmed.is_empty() {
            return Err("historical RPC URL must not be empty".to_string());
        }
        if !is_loopback_rpc_url(trimmed) {
            return Err(format!(
                "refusing non-loopback historical state RPC URL '{trimmed}' (0 Alchemy CU invariant)"
            ));
        }
        let client = GzipJsonRpcClient::new(trimmed.to_string(), GzipRpcConfig::default(), None)?;
        Ok(Self {
            client,
            timeout: DEFAULT_HISTORICAL_RPC_TIMEOUT,
            block_num_by_hash: Arc::new(RwLock::new(HashMap::new())),
            block_hash_by_num: Arc::new(RwLock::new(HashMap::new())),
        })
    }

    /// Creates a reader targeting [`DEFAULT_LOOPBACK_RETH_RPC_URL`] (`http://127.0.0.1:8545`).
    pub fn default_loopback() -> Result<Self, String> {
        Self::new(DEFAULT_LOOPBACK_RETH_RPC_URL)
    }

    /// Overrides the per-request RPC timeout (clamped to `>= 100 ms`).
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout.max(Duration::from_millis(100));
        self
    }

    /// Returns the configured loopback Reth JSON-RPC URL.
    #[inline]
    pub fn url(&self) -> &str {
        self.client.url()
    }

    /// Queries `eth_getBlockByNumber("latest", false)` on the local loopback Reth node and
    /// returns `(block_number, block_hash)`.
    pub fn fetch_latest_block_number_and_hash(&self) -> Result<(u64, B256), String> {
        let hdr = self.fetch_latest_block_header()?;
        Ok((hdr.number, hdr.hash))
    }

    /// Queries `eth_getBlockByNumber("latest", false)` on the local loopback Reth node and
    /// returns a [`BlockHeaderSummary`], pre-registering the canonical `(number, hash)` and
    /// parent `(number - 1, parent_hash)` mappings in this reader's header cache.
    pub fn fetch_latest_block_header(&self) -> Result<BlockHeaderSummary, String> {
        let result = self.call_single("eth_getBlockByNumber", json!(["latest", false]))?;
        if result.is_null() {
            return Err("eth_getBlockByNumber(latest): block not found".to_string());
        }
        let num_str = result
            .get("number")
            .and_then(Value::as_str)
            .ok_or_else(|| "eth_getBlockByNumber(latest) missing 'number'".to_string())?;
        let hash_str = result
            .get("hash")
            .and_then(Value::as_str)
            .ok_or_else(|| "eth_getBlockByNumber(latest) missing 'hash'".to_string())?;
        let parent_hash_str = result
            .get("parentHash")
            .and_then(Value::as_str)
            .ok_or_else(|| "eth_getBlockByNumber(latest) missing 'parentHash'".to_string())?;
        let ts_str = result
            .get("timestamp")
            .and_then(Value::as_str)
            .ok_or_else(|| "eth_getBlockByNumber(latest) missing 'timestamp'".to_string())?;
        let gas_limit_str = result
            .get("gasLimit")
            .and_then(Value::as_str)
            .ok_or_else(|| "eth_getBlockByNumber(latest) missing 'gasLimit'".to_string())?;
        let gas_used_str = result
            .get("gasUsed")
            .and_then(Value::as_str)
            .ok_or_else(|| "eth_getBlockByNumber(latest) missing 'gasUsed'".to_string())?;
        let base_fee_wei = match result.get("baseFeePerGas").and_then(Value::as_str) {
            Some(bf) => u128::try_from(parse_hex_u256(
                bf,
                "eth_getBlockByNumber(latest).baseFeePerGas",
            )?)
            .map_err(|_| "eth_getBlockByNumber(latest).baseFeePerGas overflows u128".to_string())?,
            None => 0,
        };
        let number = parse_hex_u64(num_str, "eth_getBlockByNumber(latest).number")?;
        let hash = parse_hex_b256(hash_str, "eth_getBlockByNumber(latest).hash")?;
        let parent_hash =
            parse_hex_b256(parent_hash_str, "eth_getBlockByNumber(latest).parentHash")?;
        let timestamp_sec = parse_hex_u64(ts_str, "eth_getBlockByNumber(latest).timestamp")?;
        let gas_limit = parse_hex_u64(gas_limit_str, "eth_getBlockByNumber(latest).gasLimit")?;
        let gas_used = parse_hex_u64(gas_used_str, "eth_getBlockByNumber(latest).gasUsed")?;
        self.register_canonical_block(number, hash);
        if number > 0 && !parent_hash.is_zero() {
            self.register_canonical_block(number - 1, parent_hash);
        }
        Ok(BlockHeaderSummary {
            number,
            hash,
            parent_hash,
            timestamp_sec,
            base_fee_per_gas_wei: base_fee_wei,
            gas_limit,
            gas_used,
            slot: None,
        })
    }

    /// Pre-registers a verified canonical `(block_number, block_hash)` mapping to skip redundant
    /// `eth_getBlockByHash` / `eth_getBlockByNumber` calls.
    pub fn register_canonical_block(&self, block_number: u64, block_hash: B256) {
        if block_hash.is_zero() {
            return;
        }
        {
            let mut by_hash = self
                .block_num_by_hash
                .write()
                .unwrap_or_else(|e| e.into_inner());
            if by_hash.len() >= MAX_CACHED_BLOCK_HEADERS && !by_hash.contains_key(&block_hash) {
                by_hash.clear();
            }
            by_hash.insert(block_hash, block_number);
        }
        {
            let mut by_num = self
                .block_hash_by_num
                .write()
                .unwrap_or_else(|e| e.into_inner());
            if by_num.len() >= MAX_CACHED_BLOCK_HEADERS && !by_num.contains_key(&block_number) {
                by_num.clear();
            }
            by_num.insert(block_number, block_hash);
        }
    }

    fn execute_rpc_raw(&self, methods: &[&str], body: String) -> Result<String, String> {
        let rt = dedicated_historical_rpc_runtime()?;
        let client = self.client.clone();
        let timeout = self.timeout;
        let methods_owned: Vec<String> = methods.iter().map(|s| (*s).to_string()).collect();
        let label = methods.join("+");
        let (tx, rx) = std::sync::mpsc::sync_channel::<Result<String, String>>(1);

        rt.spawn(async move {
            let method_refs: Vec<&str> = methods_owned.iter().map(String::as_str).collect();
            let res = match tokio::time::timeout(
                timeout,
                client.post_raw_json(&method_refs, &body),
            )
            .await
            {
                Ok(Ok(text)) => Ok(text),
                Ok(Err((cat, msg))) => Err(format!(
                    "historical loopback RPC [{}] {cat:?}: {msg}",
                    method_refs.join("+")
                )),
                Err(_) => Err(format!(
                    "historical loopback RPC [{}] timed out after {}ms",
                    method_refs.join("+"),
                    timeout.as_millis()
                )),
            };
            let _ = tx.send(res);
        });

        let wait_timeout = timeout.saturating_add(Duration::from_millis(500));
        let wait_fn = move || {
            rx.recv_timeout(wait_timeout).map_err(|_| {
                format!(
                    "historical loopback RPC [{label}] bridge timed out after {}ms",
                    wait_timeout.as_millis()
                )
            })?
        };

        match tokio::runtime::Handle::try_current() {
            Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
                tokio::task::block_in_place(wait_fn)
            }
            _ => wait_fn(),
        }
    }

    fn call_single(&self, method: &str, params: Value) -> Result<Value, String> {
        let body = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "id": 1u64,
            "method": method,
            "params": params,
        }))
        .map_err(|e| format!("serialize {method} request: {e}"))?;
        let text = self.execute_rpc_raw(&[method], body)?;
        let parsed: Value =
            serde_json::from_str(&text).map_err(|e| format!("parse {method} JSON response: {e}"))?;
        Ok(extract_rpc_result(&parsed, method)?.clone())
    }
}

impl HistoricalStateReader for LoopbackRethHistoricalStateReader {
    fn resolve_block_number(&self, block_hash: B256) -> Result<Option<u64>, String> {
        if block_hash.is_zero() {
            return Ok(None);
        }
        if let Some(&cached) = self
            .block_num_by_hash
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(&block_hash)
        {
            return Ok(Some(cached));
        }

        let result = self.call_single(
            "eth_getBlockByHash",
            json!([format!("{block_hash:#x}"), false]),
        )?;
        if result.is_null() {
            return Ok(None);
        }
        let returned_hash_str = result
            .get("hash")
            .and_then(Value::as_str)
            .ok_or_else(|| "eth_getBlockByHash result missing 'hash'".to_string())?;
        let returned_hash = parse_hex_b256(returned_hash_str, "eth_getBlockByHash.hash")?;
        if returned_hash != block_hash {
            return Err(format!(
                "eth_getBlockByHash mismatch: requested {block_hash:#x}, got {returned_hash:#x}"
            ));
        }
        let num_str = result
            .get("number")
            .and_then(Value::as_str)
            .ok_or_else(|| "eth_getBlockByHash result missing 'number'".to_string())?;
        let number = parse_hex_u64(num_str, "eth_getBlockByHash.number")?;

        {
            let mut by_hash = self
                .block_num_by_hash
                .write()
                .unwrap_or_else(|e| e.into_inner());
            if by_hash.len() >= MAX_CACHED_BLOCK_HEADERS && !by_hash.contains_key(&block_hash) {
                by_hash.clear();
            }
            by_hash.insert(block_hash, number);
        }
        Ok(Some(number))
    }

    fn read_account(
        &self,
        block_number: u64,
        block_hash: B256,
        address: Address,
    ) -> Result<Option<HistoricalAccountState>, String> {
        let addr_hex = format!("{address:#x}");
        let block_sel = build_block_selector(block_number, block_hash);
        let batch_body = serde_json::to_string(&json!([
            {
                "jsonrpc": "2.0",
                "id": 1u64,
                "method": "eth_getTransactionCount",
                "params": [&addr_hex, &block_sel],
            },
            {
                "jsonrpc": "2.0",
                "id": 2u64,
                "method": "eth_getBalance",
                "params": [&addr_hex, &block_sel],
            },
            {
                "jsonrpc": "2.0",
                "id": 3u64,
                "method": "eth_getCode",
                "params": [&addr_hex, &block_sel],
            }
        ]))
        .map_err(|e| format!("serialize read_account batch: {e}"))?;

        let text = self.execute_rpc_raw(
            &["eth_getTransactionCount", "eth_getBalance", "eth_getCode"],
            batch_body,
        )?;
        let parsed: Value = serde_json::from_str(&text)
            .map_err(|e| format!("parse read_account batch JSON: {e}"))?;
        let items = parsed
            .as_array()
            .ok_or_else(|| format!("read_account batch response is not a JSON array: {parsed}"))?;

        let mut nonce_opt: Option<u64> = None;
        let mut balance_opt: Option<U256> = None;
        let mut code_opt: Option<Bytes> = None;

        for item in items {
            let id = item
                .get("id")
                .and_then(Value::as_u64)
                .ok_or_else(|| format!("read_account batch item missing numeric id: {item}"))?;
            match id {
                1 => {
                    let res = extract_rpc_result(item, "eth_getTransactionCount")?;
                    let hex_str = res.as_str().ok_or_else(|| {
                        format!("eth_getTransactionCount result not a string: {res}")
                    })?;
                    nonce_opt = Some(parse_hex_u64(hex_str, "eth_getTransactionCount")?);
                }
                2 => {
                    let res = extract_rpc_result(item, "eth_getBalance")?;
                    let hex_str = res
                        .as_str()
                        .ok_or_else(|| format!("eth_getBalance result not a string: {res}"))?;
                    balance_opt = Some(parse_hex_u256(hex_str, "eth_getBalance")?);
                }
                3 => {
                    let res = extract_rpc_result(item, "eth_getCode")?;
                    let hex_str = res
                        .as_str()
                        .ok_or_else(|| format!("eth_getCode result not a string: {res}"))?;
                    code_opt = Some(parse_hex_bytes(hex_str, "eth_getCode")?);
                }
                other => {
                    return Err(format!("unexpected read_account batch id {other}"));
                }
            }
        }

        let nonce =
            nonce_opt.ok_or_else(|| "read_account batch missing eth_getTransactionCount".to_string())?;
        let balance =
            balance_opt.ok_or_else(|| "read_account batch missing eth_getBalance".to_string())?;
        let raw_code =
            code_opt.ok_or_else(|| "read_account batch missing eth_getCode".to_string())?;

        if nonce == 0 && balance.is_zero() && raw_code.is_empty() {
            return Ok(None);
        }
        Ok(Some(HistoricalAccountState::from_parts(
            nonce, balance, raw_code,
        )))
    }

    fn read_storage(
        &self,
        block_number: u64,
        block_hash: B256,
        address: Address,
        slot: U256,
    ) -> Result<U256, String> {
        let addr_hex = format!("{address:#x}");
        let slot_hex = format!("{slot:#066x}");
        let block_sel = build_block_selector(block_number, block_hash);
        let result = self.call_single("eth_getStorageAt", json!([addr_hex, slot_hex, block_sel]))?;
        let hex_str = result
            .as_str()
            .ok_or_else(|| format!("eth_getStorageAt result not a string: {result}"))?;
        parse_hex_u256(hex_str, "eth_getStorageAt")
    }

    fn read_code_at_address(
        &self,
        block_number: u64,
        block_hash: B256,
        address: Address,
    ) -> Result<Bytes, String> {
        let addr_hex = format!("{address:#x}");
        let block_sel = build_block_selector(block_number, block_hash);
        let result = self.call_single("eth_getCode", json!([addr_hex, block_sel]))?;
        let hex_str = result
            .as_str()
            .ok_or_else(|| format!("eth_getCode result not a string: {result}"))?;
        parse_hex_bytes(hex_str, "eth_getCode")
    }

    fn read_block_hash(&self, block_number: u64) -> Result<B256, String> {
        if let Some(&cached) = self
            .block_hash_by_num
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(&block_number)
        {
            return Ok(cached);
        }

        let result = self.call_single(
            "eth_getBlockByNumber",
            json!([format!("0x{block_number:x}"), false]),
        )?;
        if result.is_null() {
            return Err(format!(
                "eth_getBlockByNumber(0x{block_number:x}): block not found"
            ));
        }
        let returned_num_str = result
            .get("number")
            .and_then(Value::as_str)
            .ok_or_else(|| "eth_getBlockByNumber result missing 'number'".to_string())?;
        let returned_num = parse_hex_u64(returned_num_str, "eth_getBlockByNumber.number")?;
        if returned_num != block_number {
            return Err(format!(
                "eth_getBlockByNumber mismatch: requested {block_number}, got {returned_num}"
            ));
        }
        let hash_str = result
            .get("hash")
            .and_then(Value::as_str)
            .ok_or_else(|| "eth_getBlockByNumber result missing 'hash'".to_string())?;
        let hash = parse_hex_b256(hash_str, "eth_getBlockByNumber.hash")?;

        self.register_canonical_block(block_number, hash);
        Ok(hash)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_primitives::{address, keccak256, KECCAK256_EMPTY};
    use mev_revm::{
        MdbxOpenMode, MdbxThreadPolicy, RevmCoreInner, StateDb, StateDbConfig, VerifiedReadMode,
    };
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    fn spawn_mock_reth_rpc_server(
        handler: impl Fn(Value) -> Value + Send + Sync + 'static,
    ) -> (String, Arc<AtomicBool>, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock loopback rpc");
        listener
            .set_nonblocking(true)
            .expect("set_nonblocking mock rpc");
        let addr = listener.local_addr().expect("local_addr");
        let stop = Arc::new(AtomicBool::new(false));
        let stop_bg = Arc::clone(&stop);
        let handler = Arc::new(handler);

        let handle = std::thread::spawn(move || {
            while !stop_bg.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                        let mut buf = Vec::with_capacity(4096);
                        let mut tmp = [0u8; 4096];
                        let mut header_end = None;
                        let mut content_len = 0usize;
                        loop {
                            match stream.read(&mut tmp) {
                                Ok(0) => break,
                                Ok(n) => {
                                    buf.extend_from_slice(&tmp[..n]);
                                    if header_end.is_none() {
                                        if let Some(pos) =
                                            buf.windows(4).position(|w| w == b"\r\n\r\n")
                                        {
                                            header_end = Some(pos + 4);
                                            let hdr_str =
                                                String::from_utf8_lossy(&buf[..pos]);
                                            for line in hdr_str.lines() {
                                                if let Some((k, v)) = line.split_once(':') {
                                                    if k.trim()
                                                        .eq_ignore_ascii_case("content-length")
                                                    {
                                                        content_len =
                                                            v.trim().parse().unwrap_or(0);
                                                    }
                                                }
                                            }
                                        }
                                    }
                                    if let Some(end) = header_end {
                                        if buf.len() >= end + content_len {
                                            break;
                                        }
                                    }
                                }
                                Err(_) => break,
                            }
                        }
                        let Some(end) = header_end else {
                            continue;
                        };
                        let body_slice = &buf[end..buf.len().min(end + content_len)];
                        let Ok(req_val) = serde_json::from_slice::<Value>(body_slice) else {
                            continue;
                        };
                        let resp_val = if let Some(arr) = req_val.as_array() {
                            // Deliberately reverse batch order to verify ID-based response matching.
                            let mut out: Vec<Value> =
                                arr.iter().cloned().map(|v| handler(v)).collect();
                            out.reverse();
                            Value::Array(out)
                        } else {
                            handler(req_val)
                        };
                        let resp_body =
                            serde_json::to_string(&resp_val).expect("serialize mock response");
                        let http = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            resp_body.len(),
                            resp_body
                        );
                        let _ = stream.write_all(http.as_bytes());
                        let _ = stream.flush();
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(2));
                    }
                    Err(_) => break,
                }
            }
        });
        (format!("http://{addr}"), stop, handle)
    }

    #[test]
    fn rejects_non_loopback_rpc_urls_fail_closed() {
        assert!(LoopbackRethHistoricalStateReader::new("https://eth-mainnet.g.alchemy.com/v2/abc")
            .is_err());
        assert!(LoopbackRethHistoricalStateReader::new("http://10.0.0.5:8545").is_err());
        assert!(LoopbackRethHistoricalStateReader::new("").is_err());
        assert!(LoopbackRethHistoricalStateReader::new("http://127.0.0.1:8545").is_ok());
        assert!(LoopbackRethHistoricalStateReader::new("http://localhost:8545").is_ok());
    }

    #[test]
    fn mock_reth_rpc_roundtrip_and_state_db_historical_mode_integration() {
        let block_num = 26_740_000u64;
        let block_hash = B256::repeat_byte(0xab);
        let prev_hash = B256::repeat_byte(0xaa);
        let contract = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");
        let eoa = address!("b8578b6de173c8554ff0390db5a7effa567dda3c");
        let empty = address!("0000000000000000000000000000000000001234");
        let contract_code = Bytes::from_static(&[0x60, 0x2a, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3]);
        let contract_code_hash = keccak256(&contract_code);
        let rpc_calls = Arc::new(AtomicUsize::new(0));
        let rpc_calls_bg = Arc::clone(&rpc_calls);
        let contract_code_hex = format!("0x{}", hex::encode(&contract_code));

        let (url, stop, handle) = spawn_mock_reth_rpc_server(move |req| {
            rpc_calls_bg.fetch_add(1, Ordering::Relaxed);
            let id = req.get("id").cloned().unwrap_or(json!(1));
            let method = req.get("method").and_then(Value::as_str).unwrap_or("");
            let params = req.get("params").and_then(Value::as_array).cloned().unwrap_or_default();
            match method {
                "eth_getBlockByHash" => {
                    let h = params.first().and_then(Value::as_str).unwrap_or("");
                    if h.eq_ignore_ascii_case(&format!("{block_hash:#x}")) {
                        json!({"jsonrpc":"2.0","id":id,"result":{"number":format!("0x{block_num:x}"),"hash":format!("{block_hash:#x}")}})
                    } else {
                        json!({"jsonrpc":"2.0","id":id,"result":null})
                    }
                }
                "eth_getBlockByNumber" => {
                    let n = params.first().and_then(Value::as_str).unwrap_or("");
                    if n.eq_ignore_ascii_case(&format!("0x{block_num:x}")) {
                        json!({"jsonrpc":"2.0","id":id,"result":{"number":format!("0x{block_num:x}"),"hash":format!("{block_hash:#x}")}})
                    } else if n.eq_ignore_ascii_case(&format!("0x{:x}", block_num - 1)) {
                        json!({"jsonrpc":"2.0","id":id,"result":{"number":format!("0x{:x}", block_num - 1),"hash":format!("{prev_hash:#x}")}})
                    } else {
                        json!({"jsonrpc":"2.0","id":id,"result":null})
                    }
                }
                "eth_getTransactionCount" => {
                    let a = params.first().and_then(Value::as_str).unwrap_or("");
                    assert_eq!(
                        params.get(1),
                        Some(&json!({"blockHash": format!("{block_hash:#x}")})),
                        "must pass EIP-1898 blockHash object"
                    );
                    let res = if a.eq_ignore_ascii_case(&format!("{contract:#x}")) {
                        "0x1"
                    } else if a.eq_ignore_ascii_case(&format!("{eoa:#x}")) {
                        "0x2a"
                    } else {
                        "0x0"
                    };
                    json!({"jsonrpc":"2.0","id":id,"result":res})
                }
                "eth_getBalance" => {
                    let a = params.first().and_then(Value::as_str).unwrap_or("");
                    let res = if a.eq_ignore_ascii_case(&format!("{contract:#x}")) {
                        "0xde0b6b3a7640000"
                    } else if a.eq_ignore_ascii_case(&format!("{eoa:#x}")) {
                        "0x64"
                    } else {
                        "0x0"
                    };
                    json!({"jsonrpc":"2.0","id":id,"result":res})
                }
                "eth_getCode" => {
                    let a = params.first().and_then(Value::as_str).unwrap_or("");
                    let res = if a.eq_ignore_ascii_case(&format!("{contract:#x}")) {
                        contract_code_hex.as_str()
                    } else {
                        "0x"
                    };
                    json!({"jsonrpc":"2.0","id":id,"result":res})
                }
                "eth_getStorageAt" => {
                    let slot = params.get(1).and_then(Value::as_str).unwrap_or("");
                    assert_eq!(
                        params.get(2),
                        Some(&json!({"blockHash": format!("{block_hash:#x}")}))
                    );
                    let res = if slot.ends_with("0003") {
                        "0x00000000000000000000000000000000000000000000000000000000000003e8"
                    } else {
                        "0x0000000000000000000000000000000000000000000000000000000000000000"
                    };
                    json!({"jsonrpc":"2.0","id":id,"result":res})
                }
                _ => json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"unknown"}}),
            }
        });

        let reader = Arc::new(
            LoopbackRethHistoricalStateReader::new(url)
                .expect("create reader")
                .with_timeout(Duration::from_secs(3)),
        );

        assert_eq!(
            reader.resolve_block_number(block_hash).expect("resolve"),
            Some(block_num)
        );
        assert_eq!(
            reader.resolve_block_number(B256::repeat_byte(0xff)).expect("resolve miss"),
            None
        );
        assert_eq!(
            reader.read_block_hash(block_num - 1).expect("read_block_hash"),
            prev_hash
        );

        let acct_c = reader
            .read_account(block_num, block_hash, contract)
            .expect("read contract")
            .expect("contract exists");
        assert_eq!(acct_c.nonce, 1);
        assert_eq!(acct_c.balance, U256::from(1_000_000_000_000_000_000u128));
        assert_eq!(acct_c.code_hash, contract_code_hash);
        assert_eq!(acct_c.code.as_ref(), Some(&contract_code));

        let acct_eoa = reader
            .read_account(block_num, block_hash, eoa)
            .expect("read eoa")
            .expect("eoa exists");
        assert_eq!(acct_eoa.nonce, 42);
        assert_eq!(acct_eoa.balance, U256::from(100u64));
        assert_eq!(acct_eoa.code_hash, KECCAK256_EMPTY);
        assert!(acct_eoa.code.is_none());

        assert_eq!(
            reader.read_account(block_num, block_hash, empty).expect("empty"),
            None
        );
        assert_eq!(
            reader
                .read_storage(block_num, block_hash, contract, U256::from(3u64))
                .expect("storage"),
            U256::from(1_000u64)
        );
        assert_eq!(
            reader
                .read_code_at_address(block_num, block_hash, contract)
                .expect("code"),
            contract_code
        );

        // Verify calling from BOTH current-thread and multi-thread Tokio runtimes never panics!
        let rt_cur = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("current_thread rt");
        rt_cur.block_on(async {
            let v = reader
                .read_storage(block_num, block_hash, contract, U256::from(3u64))
                .expect("read_storage inside current_thread tokio");
            assert_eq!(v, U256::from(1_000u64));
        });
        let rt_mt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("multi_thread rt");
        rt_mt.block_on(async {
            let v = reader
                .read_storage(block_num, block_hash, contract, U256::from(3u64))
                .expect("read_storage inside multi_thread tokio");
            assert_eq!(v, U256::from(1_000u64));
        });

        // Verify `StateDb::open_historical_rpc` + `RevmCoreInner` executes cleanly on `HistoricalRpc`!
        let state_db = Arc::new(StateDb::open_historical_rpc(
            Arc::clone(&reader) as Arc<dyn HistoricalStateReader>,
            StateDbConfig::production_strict(),
        ));
        let mode = state_db
            .verify_tip_for_parent(block_hash)
            .expect("verify_tip_for_parent");
        assert!(
            matches!(
                mode,
                VerifiedReadMode::HistoricalRpc {
                    block_number,
                    block_hash: bh,
                } if block_number == block_num && bh == block_hash
            ),
            "expected HistoricalRpc({block_num}, {block_hash:#x}), got {mode:?}"
        );
        let revm = RevmCoreInner::new_inproc(Arc::clone(&state_db), 2).expect("revm");
        let owner_bal = revm
            .read_owner_eth_balance_inproc(block_hash, eoa)
            .expect("read_owner_eth_balance_inproc via HistoricalRpc");
        assert_eq!(owner_bal, Some(U256::from(100u64)));
        assert!(rpc_calls.load(Ordering::Relaxed) > 0);

        stop.store(true, Ordering::Release);
        let _ = handle.join();
    }

    /// Live local-Reth equivalence test proving `DirectMdbxTip` and
    /// `LoopbackRethHistoricalStateReader` (`HistoricalRpc`) return byte-identical
    /// account (`nonce`, `balance`, `code_hash`), contract bytecode, storage slots,
    /// `BLOCKHASH(n)`, and real REVM `eth_call` output on the EXACT SAME live Reth head block!
    #[test]
    #[ignore = "requires live local Reth at 127.0.0.1:8545 and /mnt/reth/mainnet/db"]
    fn live_reth_mdbx_vs_historical_rpc_byte_identical_equivalence() {
        let db_path = Path::new("/mnt/reth/mainnet/db");
        assert!(
            db_path.is_dir(),
            "missing local Reth MDBX directory at {}",
            db_path.display()
        );

        let mdbx_db = Arc::new(
            StateDb::open_mdbx(
                db_path,
                MdbxOpenMode::ReadOnlyMmap,
                StateDbConfig::production_strict()
                    .with_thread_policy(MdbxThreadPolicy::AllowTestHarness),
            )
            .expect("open live Reth MDBX read-only"),
        );
        let hist_reader = Arc::new(
            LoopbackRethHistoricalStateReader::default_loopback()
                .expect("build LoopbackRethHistoricalStateReader"),
        );
        let hist_db = Arc::new(StateDb::open_historical_rpc(
            Arc::clone(&hist_reader) as Arc<dyn HistoricalStateReader>,
            StateDbConfig::production_strict()
                .with_thread_policy(MdbxThreadPolicy::AllowTestHarness),
        ));

        // Capture a consistent live MDBX tip `(tip_block, tip_hash)` where `!state_masking_active`.
        // On Reth 2.12+ V2 (`static_files/`), `status.tip_block_hash` may be `None` (canonical
        // headers live outside MDBX while `HeaderNumbers[hash] -> block_number` lives in MDBX), so
        // resolve the hash via `hist_reader.read_block_hash(persisted_block)` and verify via
        // `open_verified_batch_tx_for_parent(tip_hash)` against MDBX `HeaderNumbers`.
        let mut pinned = None;
        let mut last_diag = String::new();
        for _ in 0..20 {
            let status = mdbx_db
                .tip_status()
                .expect("inspect_tip")
                .expect("mdbx present");
            if status.state_masking_active || status.persisted_block == 0 {
                last_diag = format!("masked_or_zero: {status:?}");
                std::thread::sleep(Duration::from_millis(50));
                continue;
            }
            let tip_hash = match status.tip_block_hash {
                Some(h) if !h.is_zero() => h,
                _ => match hist_reader.read_block_hash(status.persisted_block) {
                    Ok(h) if !h.is_zero() => h,
                    Ok(_) => {
                        last_diag = format!(
                            "zero tip hash from hist_reader for block {}",
                            status.persisted_block
                        );
                        std::thread::sleep(Duration::from_millis(50));
                        continue;
                    }
                    Err(e) => {
                        last_diag = format!(
                            "hist_reader.read_block_hash({}) err={e}",
                            status.persisted_block
                        );
                        std::thread::sleep(Duration::from_millis(50));
                        continue;
                    }
                },
            };
            mdbx_db.register_canonical_block_hash(status.persisted_block, tip_hash);
            match mdbx_db.open_verified_batch_tx_for_parent(tip_hash) {
                Ok((VerifiedReadMode::DirectMdbxTip { .. }, Some(batch_tx))) => {
                    pinned = Some((status.persisted_block, tip_hash, batch_tx));
                    break;
                }
                Ok((mode, tx_opt)) => {
                    last_diag = format!(
                        "unexpected mode={mode:?} has_tx={} status={status:?}",
                        tx_opt.is_some()
                    );
                }
                Err(e) => {
                    last_diag = format!(
                        "open_verified_batch_tx_for_parent({tip_hash:#x}) err={e} status={status:?}"
                    );
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let (tip_block, tip_hash, mdbx_tx) = pinned.unwrap_or_else(|| {
            panic!(
                "failed to acquire steady unmasked live Reth DirectMdbxTip: last_diag={last_diag}"
            )
        });

        // 1. `resolve_block_number` and `verify_tip_for_parent` agree on exact `(tip_block, tip_hash)`.
        assert_eq!(
            hist_reader
                .resolve_block_number(tip_hash)
                .expect("hist resolve_block_number"),
            Some(tip_block),
            "HistoricalRpc must resolve the exact same block number for tip_hash={tip_hash:#x}"
        );
        let hist_mode = hist_db
            .verify_tip_for_parent(tip_hash)
            .expect("hist verify_tip_for_parent");
        assert!(
            matches!(
                hist_mode,
                VerifiedReadMode::HistoricalRpc {
                    block_number,
                    block_hash: bh,
                } if block_number == tip_block && bh == tip_hash
            ),
            "expected HistoricalRpc({tip_block}, {tip_hash:#x}), got {hist_mode:?}"
        );

        let weth = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");
        let botvm = address!("c02fc3e648d963f146f60bceb3c5a5488eb333e9");
        let usdc = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
        let owner = address!("b8578b6de173c8554ff0390db5a7effa567dda3c");
        let empty = address!("0000000000000000000000000000000000009999");

        // 2. Byte-identical accounts (`nonce`, `balance`, `code_hash`) and contract bytecode.
        for addr in [weth, botvm, usdc, owner, empty] {
            let mdbx_acct = mdbx_tx.read_account(addr).expect("mdbx read_account");
            let hist_acct = hist_reader
                .read_account(tip_block, tip_hash, addr)
                .expect("hist read_account");
            match (mdbx_acct, hist_acct) {
                (None, None) => {}
                (Some(m), Some(h)) => {
                    assert_eq!(m.nonce, h.nonce, "nonce mismatch for {addr:#x}");
                    assert_eq!(m.balance, h.balance, "balance mismatch for {addr:#x}");
                    let m_code_hash = if m.code_hash == B256::ZERO {
                        KECCAK256_EMPTY
                    } else {
                        m.code_hash
                    };
                    assert_eq!(m_code_hash, h.code_hash, "code_hash mismatch for {addr:#x}");
                    if m_code_hash != KECCAK256_EMPTY {
                        let m_code = mdbx_tx
                            .read_bytecode_by_hash(m_code_hash)
                            .expect("mdbx read_bytecode")
                            .expect("mdbx bytecode present");
                        let h_code = h.code.expect("hist read_account must return bytecode");
                        assert_eq!(
                            m_code.original_bytes().as_ref(),
                            h_code.as_ref(),
                            "bytecode mismatch for {addr:#x}"
                        );
                        let h_code_direct = hist_reader
                            .read_code_at_address(tip_block, tip_hash, addr)
                            .expect("hist read_code_at_address");
                        assert_eq!(
                            m_code.original_bytes().as_ref(),
                            h_code_direct.as_ref(),
                            "read_code_at_address mismatch for {addr:#x}"
                        );
                    }
                }
                (m, h) => panic!("account presence mismatch for {addr:#x}: mdbx={m:?} hist={h:?}"),
            }
        }

        // 3. Byte-identical storage slots across WETH, BotVM, and USDC.
        let mut weth_bal_preimage = [0u8; 64];
        weth_bal_preimage[12..32].copy_from_slice(botvm.as_slice());
        weth_bal_preimage[63] = 3;
        let weth_botvm_bal_slot = U256::from_be_bytes(keccak256(weth_bal_preimage).0);

        let storage_checks = [
            (weth, U256::from(0u64)),
            (weth, U256::from(1u64)),
            (weth, U256::from(2u64)),
            (weth, weth_botvm_bal_slot),
            (botvm, U256::from(0u64)),
            (botvm, U256::from(1u64)),
            (botvm, U256::from(2u64)),
            (usdc, U256::from(0u64)),
            (usdc, U256::from(9u64)),
            (usdc, U256::from(10u64)),
        ];
        for (addr, slot) in storage_checks {
            let m_val = mdbx_tx
                .read_storage(addr, slot)
                .expect("mdbx read_storage");
            let h_val = hist_reader
                .read_storage(tip_block, tip_hash, addr, slot)
                .expect("hist read_storage");
            assert_eq!(
                m_val, h_val,
                "storage mismatch at ({addr:#x}, slot={slot:#x}): mdbx={m_val:#x} hist={h_val:#x}"
            );
        }

        // 4. Byte-identical canonical `block_hash(n)` lookups (comparing `CanonicalHeaders` on
        //    Reth V1 and verifying roundtrip hash<->number consistency on Reth V2 `static_files/`).
        for offset in [0u64, 1, 2, 10] {
            let bn = tip_block.saturating_sub(offset);
            let h_hash = hist_reader
                .read_block_hash(bn)
                .expect("hist read_block_hash");
            assert!(!h_hash.is_zero(), "expected non-zero block_hash at {bn}");
            if let Some(m_hash) = mdbx_tx
                .canonical_header_hash(bn)
                .expect("mdbx canonical_header_hash")
            {
                assert_eq!(
                    m_hash, h_hash,
                    "block_hash mismatch at block {bn}: mdbx={m_hash:#x} hist={h_hash:#x}"
                );
            } else {
                // Reth V2 stores `CanonicalHeaders` in `static_files/` rather than MDBX; verify
                // reverse hash->number consistency and MDBX tip agreement at offset 0.
                assert_eq!(
                    hist_reader
                        .resolve_block_number(h_hash)
                        .expect("hist resolve_block_number"),
                    Some(bn),
                    "reverse block number mismatch for {h_hash:#x}"
                );
                if offset == 0 {
                    assert_eq!(h_hash, tip_hash);
                }
            }
        }
        drop(mdbx_tx);

        // 5. End-to-end `RevmCoreInner` parity on owner ETH balance (`DirectMdbxTip` vs `HistoricalRpc`).
        let revm_mdbx = RevmCoreInner::new_inproc(Arc::clone(&mdbx_db), 2).expect("revm mdbx");
        let revm_hist = RevmCoreInner::new_inproc(Arc::clone(&hist_db), 2).expect("revm hist");
        let bal_mdbx = revm_mdbx
            .read_owner_eth_balance_inproc(tip_hash, owner)
            .expect("mdbx owner balance");
        let bal_hist = revm_hist
            .read_owner_eth_balance_inproc(tip_hash, owner)
            .expect("hist owner balance");
        assert_eq!(bal_mdbx, bal_hist, "RevmCoreInner owner balance mismatch");
    }
}
