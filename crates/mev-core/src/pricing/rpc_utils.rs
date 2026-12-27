//! Pure-Rust RPC utilities replacing:
//! - `shared/rpc/execution-error-classifier.ts`
//! - `shared/rpc/gzip-json-rpc-provider.ts`
//! - `shared/state/alchemy-rpc-meter.ts`

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::io::Write;
use std::sync::Mutex;

use flate2::Compression;
use flate2::write::GzEncoder;
use serde::{Deserialize, Serialize};

// ─── Execution Error Classifier ────────────────────────────────────────────

const RETH_EXECUTION_ERROR_CODES: [i64; 3] = [-32000, -32003, -32015];

#[derive(Debug, Clone, Default)]
pub struct RpcErrorInfo {
    pub code: Option<i64>,
    pub code_str: Option<String>,
    pub message: String,
    pub has_cause: bool,
    pub http_status: Option<u16>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RpcErrorCategory {
    EvmRevert,
    Quota,
    Transient,
    Deadline,
    Malformed,
    Fatal,
}

fn has_transport_envelope(err: &RpcErrorInfo) -> bool {
    err.has_cause || err.http_status.is_some_and(|s| s >= 400)
}

/// True when `err` is a Reth raw EVM halt (`EVM error: <HaltReason>`) on an execution-error code
/// without an HTTP/transport envelope.
pub fn is_reth_evm_halt_error(err: &RpcErrorInfo) -> bool {
    if !err
        .code
        .is_some_and(|c| RETH_EXECUTION_ERROR_CODES.contains(&c))
        || has_transport_envelope(err)
    {
        return false;
    }
    let trimmed = err.message.trim();
    if trimmed.len() <= 10 || !trimmed[..10].eq_ignore_ascii_case("evm error:") {
        return false;
    }
    let rest = trimmed[10..].trim_start();
    if rest.is_empty() {
        return false;
    }
    let bytes = rest.as_bytes();
    bytes[0].is_ascii_alphabetic()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'_')
}

/// True when `err` is a Reth EVM halt or standard EVM failure prefix on an execution-error code.
pub fn is_reth_execution_failure(err: &RpcErrorInfo) -> bool {
    if is_reth_evm_halt_error(err) {
        return true;
    }
    if !err
        .code
        .is_some_and(|c| RETH_EXECUTION_ERROR_CODES.contains(&c))
        || has_transport_envelope(err)
    {
        return false;
    }
    let lower = err.message.trim().to_ascii_lowercase();
    let prefixes = [
        "execution reverted",
        "invalid opcode",
        "invalid jump destination",
        "stack underflow",
        "stack overflow",
        "out of gas",
    ];
    prefixes.iter().any(|p| {
        if let Some(rest) = lower.strip_prefix(p) {
            rest.is_empty()
                || !rest
                    .as_bytes()
                    .first()
                    .is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_')
        } else {
            false
        }
    })
}

/// Coarse, secret-free category for any RPC / simulator failure (mirrors `classifyRpcError`).
pub fn classify_rpc_error(err: &RpcErrorInfo) -> RpcErrorCategory {
    let msg = err.message.to_ascii_lowercase();
    if msg.contains("429")
        || msg.contains("rate limit")
        || msg.contains("rate-limit")
        || msg.contains("ratelimit")
        || msg.contains("too many requests")
        || msg.contains("compute units per second")
        || msg.contains("capacity limit")
        || msg.contains("quota")
        || (msg.contains("exceeded ") && msg.contains("limit"))
    {
        return RpcErrorCategory::Quota;
    }
    if msg.contains("deadline")
        || msg.contains("timed out")
        || msg.contains("timeout")
        || msg.contains("etimedout")
    {
        return RpcErrorCategory::Deadline;
    }
    if msg.contains("block gas limit exceeded")
        || msg.contains("gas limit reached")
        || msg.contains("exceeds block gas limit")
    {
        return RpcErrorCategory::Transient;
    }
    if msg.contains("econnreset")
        || msg.contains("econnrefused")
        || msg.contains("enotfound")
        || msg.contains("socket hang up")
        || msg.contains("fetch failed")
        || msg.contains("network error")
        || msg.contains("bad gateway")
        || msg.contains("service unavailable")
        || msg.contains("header not found")
        || msg.contains("missing trie node")
        || msg.contains("internal error")
        || msg.contains("http 5")
        || matches!(err.code, Some(-32603 | -32005 | -32002))
    {
        return RpcErrorCategory::Transient;
    }
    if is_reth_execution_failure(err)
        || err.code == Some(3)
        || err.code_str.as_deref() == Some("CALL_EXCEPTION")
        || msg.contains("execution reverted")
        || msg.contains("invalidfeopcode")
        || msg.contains("out of gas")
        || msg.contains("invalid opcode")
    {
        return RpcErrorCategory::EvmRevert;
    }
    if msg.contains("invalid json")
        || msg.contains("unexpected token")
        || msg.contains("malformed")
        || msg.contains("protocol-fault")
        || msg.contains("invalid response")
    {
        return RpcErrorCategory::Malformed;
    }
    RpcErrorCategory::Fatal
}

// ─── Gzip JSON-RPC Request Helper ──────────────────────────────────────────

pub const DEFAULT_RPC_GZIP_MIN_BYTES: usize = 1024;
pub const DEFAULT_RPC_GZIP_LEVEL: u32 = 1;
/// Alchemy zip-bomb guard rejects ratios > ~35x; cap at 25x so zero-padded ABI payloads pass safely.
pub const DEFAULT_RPC_GZIP_MAX_RATIO: usize = 25;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GzipRpcConfig {
    pub enabled: bool,
    pub min_bytes: usize,
    pub level: u32,
    pub max_ratio: usize,
}

impl Default for GzipRpcConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            min_bytes: DEFAULT_RPC_GZIP_MIN_BYTES,
            level: DEFAULT_RPC_GZIP_LEVEL,
            max_ratio: DEFAULT_RPC_GZIP_MAX_RATIO,
        }
    }
}

pub fn parse_gzip_rpc_enabled(raw: Option<&str>) -> Result<bool, String> {
    match raw {
        None | Some("") => Ok(true),
        Some(s) if s == "0" || s.eq_ignore_ascii_case("false") => Ok(false),
        Some(s) if s == "1" || s.eq_ignore_ascii_case("true") => Ok(true),
        Some(_) => Err("SEARCHER_RPC_GZIP_REQUESTS must be 0, 1, false, or true".to_string()),
    }
}

/// True for loopback HTTP/WS URLs (`localhost`, `127.0.0.1`, `::1`, `0.0.0.0`, `*.localhost`).
pub fn is_loopback_rpc_url(url: &str) -> bool {
    let Some(scheme_pos) = url.find("://") else {
        return false;
    };
    let rest = &url[scheme_pos + 3..];
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    let host = if let Some(after_open) = host_port.strip_prefix('[') {
        after_open.split(']').next().unwrap_or("")
    } else {
        host_port.split(':').next().unwrap_or("")
    };
    let lower = host.to_ascii_lowercase();
    lower == "localhost"
        || lower == "127.0.0.1"
        || lower == "::1"
        || lower == "0.0.0.0"
        || lower.ends_with(".localhost")
}

pub fn should_gzip_rpc_url(url: &str, cfg: &GzipRpcConfig) -> bool {
    cfg.enabled && !is_loopback_rpc_url(url)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedRpcBody {
    pub bytes: Vec<u8>,
    pub compressed: bool,
    pub raw_bytes: usize,
}

/// Compresses a JSON-RPC request body with gzip when target is non-loopback, payload >= `min_bytes`,
/// compressed output is smaller, and compression ratio does not exceed `max_ratio` (25x).
pub fn prepare_gzip_json_rpc_body(
    url: &str,
    json_body: &str,
    cfg: &GzipRpcConfig,
) -> Result<PreparedRpcBody, String> {
    let raw = json_body.as_bytes();
    let raw_bytes = raw.len();
    if !should_gzip_rpc_url(url, cfg) || raw_bytes < cfg.min_bytes {
        return Ok(PreparedRpcBody {
            bytes: raw.to_vec(),
            compressed: false,
            raw_bytes,
        });
    }
    let mut encoder = GzEncoder::new(Vec::new(), Compression::new(cfg.level));
    encoder
        .write_all(raw)
        .map_err(|e| format!("gzip write failed: {e}"))?;
    let gz = encoder
        .finish()
        .map_err(|e| format!("gzip finish failed: {e}"))?;
    if gz.is_empty() || gz.len() >= raw_bytes || raw_bytes > gz.len().saturating_mul(cfg.max_ratio)
    {
        return Ok(PreparedRpcBody {
            bytes: raw.to_vec(),
            compressed: false,
            raw_bytes,
        });
    }
    Ok(PreparedRpcBody {
        bytes: gz,
        compressed: true,
        raw_bytes,
    })
}

// ─── Alchemy RPC Compute-Unit Meter ────────────────────────────────────────

pub const ALCHEMY_DEFAULT_CU_RATE: u64 = 20;

pub fn alchemy_cu_rate_for_method(method: &str) -> u64 {
    match method {
        "eth_chainId" => 0,
        "eth_blockNumber" | "eth_maxPriorityFeePerGas" | "eth_subscribe" => 10,
        "eth_getBlockByNumber"
        | "eth_getBlockByHash"
        | "eth_getBalance"
        | "eth_getStorageAt"
        | "eth_getCode"
        | "eth_getBlockReceipts"
        | "eth_estimateGas"
        | "eth_gasPrice"
        | "eth_feeHistory"
        | "eth_getTransactionReceipt"
        | "eth_getTransactionByHash" => 20,
        "eth_call" => 26,
        "eth_simulateV1"
        | "debug_traceCall"
        | "debug_getRawHeader"
        | "eth_sendRawTransaction" => 40,
        "eth_getLogs" => 60,
        _ => ALCHEMY_DEFAULT_CU_RATE,
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AlchemyMethodCounter {
    pub calls: u64,
    pub cu: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AlchemyRpcMeterSnapshot {
    pub http_requests: u64,
    pub rpc_items: u64,
    pub ws_requests: u64,
    pub ws_push_events: u64,
    pub cu: u64,
    pub by_method: BTreeMap<String, AlchemyMethodCounter>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AlchemyWsEventKind {
    EthSubscribe,
    NewHeadsPush,
}

/// Thread-safe O(1) Alchemy CU meter skipping loopback endpoints by default.
#[derive(Debug, Default)]
pub struct AlchemyRpcMeter {
    meter_loopback: bool,
    inner: Mutex<AlchemyRpcMeterSnapshot>,
}

impl AlchemyRpcMeter {
    pub fn new(meter_loopback: bool) -> Self {
        Self {
            meter_loopback,
            inner: Mutex::new(AlchemyRpcMeterSnapshot::default()),
        }
    }

    fn should_skip(&self, endpoint: Option<&str>) -> bool {
        !self.meter_loopback && endpoint.is_some_and(is_loopback_rpc_url)
    }

    pub fn record_http_methods(&self, methods: &[&str], endpoint: Option<&str>) {
        if self.should_skip(endpoint) {
            return;
        }
        let Ok(mut st) = self.inner.lock() else {
            return;
        };
        st.http_requests = st.http_requests.saturating_add(1);
        for &m in methods {
            if m.is_empty() {
                continue;
            }
            let rate = alchemy_cu_rate_for_method(m);
            st.rpc_items = st.rpc_items.saturating_add(1);
            st.cu = st.cu.saturating_add(rate);
            let entry = st.by_method.entry(m.to_string()).or_default();
            entry.calls = entry.calls.saturating_add(1);
            entry.cu = entry.cu.saturating_add(rate);
        }
    }

    pub fn record_ws_event(&self, kind: AlchemyWsEventKind, endpoint: Option<&str>) {
        if self.should_skip(endpoint) {
            return;
        }
        let Ok(mut st) = self.inner.lock() else {
            return;
        };
        match kind {
            AlchemyWsEventKind::EthSubscribe => {
                st.ws_requests = st.ws_requests.saturating_add(1);
                let rate = alchemy_cu_rate_for_method("eth_subscribe");
                st.cu = st.cu.saturating_add(rate);
                let entry = st.by_method.entry("eth_subscribe".to_string()).or_default();
                entry.calls = entry.calls.saturating_add(1);
                entry.cu = entry.cu.saturating_add(rate);
            }
            AlchemyWsEventKind::NewHeadsPush => {
                st.ws_push_events = st.ws_push_events.saturating_add(1);
            }
        }
    }

    pub fn snapshot(&self) -> AlchemyRpcMeterSnapshot {
        self.inner.lock().map(|g| g.clone()).unwrap_or_default()
    }

    pub fn diff(
        before: &AlchemyRpcMeterSnapshot,
        after: &AlchemyRpcMeterSnapshot,
    ) -> AlchemyRpcMeterSnapshot {
        let mut by_method = BTreeMap::new();
        for (m, end) in &after.by_method {
            let start = before.by_method.get(m).copied().unwrap_or_default();
            let calls = end.calls.saturating_sub(start.calls);
            let cu = end.cu.saturating_sub(start.cu);
            if calls > 0 || cu > 0 {
                by_method.insert(m.clone(), AlchemyMethodCounter { calls, cu });
            }
        }
        AlchemyRpcMeterSnapshot {
            http_requests: after.http_requests.saturating_sub(before.http_requests),
            rpc_items: after.rpc_items.saturating_sub(before.rpc_items),
            ws_requests: after.ws_requests.saturating_sub(before.ws_requests),
            ws_push_events: after.ws_push_events.saturating_sub(before.ws_push_events),
            cu: after.cu.saturating_sub(before.cu),
            by_method,
        }
    }
}

/// Async JSON-RPC HTTP transport wrapping `reqwest::Client` with bounded gzip request
/// compression (`prepare_gzip_json_rpc_body`), optional Alchemy CU metering, and
/// `classify_rpc_error` categorization (`shared/rpc/gzip-json-rpc-provider.ts`).
#[derive(Clone)]
pub struct GzipJsonRpcClient {
    url: String,
    client: reqwest::Client,
    gzip_cfg: GzipRpcConfig,
    meter: Option<std::sync::Arc<AlchemyRpcMeter>>,
}

impl GzipJsonRpcClient {
    pub fn new(
        url: impl Into<String>,
        gzip_cfg: GzipRpcConfig,
        meter: Option<std::sync::Arc<AlchemyRpcMeter>>,
    ) -> Result<Self, String> {
        let url = url.into();
        let loopback = is_loopback_rpc_url(&url);
        let mut builder = reqwest::Client::builder()
            .no_proxy()
            .tcp_nodelay(true)
            .pool_idle_timeout(std::time::Duration::from_secs(90));
        if loopback {
            // Loopback Reth HTTP (`127.0.0.1` / `localhost`): disable gzip decompression overhead
            // and keep persistent HTTP/1.1 keep-alive connections warm across block cutovers.
            builder = builder.no_gzip().http1_only();
        }
        let client = builder
            .build()
            .map_err(|e| format!("build reqwest client: {e}"))?;
        Ok(Self {
            url,
            client,
            gzip_cfg,
            meter,
        })
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    pub fn gzip_config(&self) -> GzipRpcConfig {
        self.gzip_cfg
    }

    /// Sends a JSON-RPC payload with automatic gzip compression (skipped on loopback or >25x
    /// ratio), recording CU usage on any attached [`AlchemyRpcMeter`].
    pub async fn post_raw_json(
        &self,
        methods: &[&str],
        json_body: &str,
    ) -> Result<String, (RpcErrorCategory, String)> {
        let prepared = prepare_gzip_json_rpc_body(&self.url, json_body, &self.gzip_cfg)
            .map_err(|e| (RpcErrorCategory::Malformed, e))?;
        if let Some(m) = &self.meter {
            m.record_http_methods(methods, Some(&self.url));
        }
        let mut req = self
            .client
            .post(&self.url)
            .header(reqwest::header::CONTENT_TYPE, "application/json");
        if is_loopback_rpc_url(&self.url) {
            req = req.header(reqwest::header::ACCEPT_ENCODING, "identity");
        }
        if prepared.compressed {
            req = req.header(reqwest::header::CONTENT_ENCODING, "gzip");
        }
        let resp = req.body(prepared.bytes).send().await.map_err(|e| {
            let msg = format!("network error: {e}");
            let cat = classify_rpc_error(&RpcErrorInfo {
                message: msg.clone(),
                has_cause: true,
                ..Default::default()
            });
            (cat, msg)
        })?;
        let status = resp.status().as_u16();
        let text = resp.text().await.map_err(|e| {
            let msg = format!("read rpc body: {e}");
            (RpcErrorCategory::Transient, msg)
        })?;
        if status >= 400 {
            let msg = format!("http {status}: {text}");
            let cat = classify_rpc_error(&RpcErrorInfo {
                message: msg.clone(),
                http_status: Some(status),
                has_cause: true,
                ..Default::default()
            });
            return Err((cat, msg));
        }
        Ok(text)
    }
}
