//! Shared header parsing, Beacon SSE framing, URL scrubbing, and pure-Rust EL JSON-RPC helpers
//! for `LiveBlockFeed`, `ReplayBlockFeed`, and `AcceptBlockFeed`.
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`
//! - ZERO OpenSSL (`rustls-tls` + `ring` only)
//! - ZERO raw `SystemTime::now()`
//! - ZERO runtime `.unwrap()` / `.expect()`
//! - ZERO credential or query-string leakage in error messages

#![forbid(unsafe_code)]

use std::fmt;

use alloy_primitives::{Address, B256};
use mev_contracts::BlockHeaderSummary;
use serde_json::{json, Value};
use url::Url;

/// Maximum buffered SSE bytes per connection before disconnecting to prevent unbounded memory growth.
pub const MAX_SSE_BUFFER_BYTES: usize = 512 * 1024;

/// Structured fail-closed error returned by `BlockFeed` loaders and transport helpers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BlockFeedError {
    InvalidUrl(String),
    NonLoopbackRpcRejected(String),
    IoError(String),
    SqliteError(String),
    JsonParseError(String),
    InvalidHeaderField {
        field: &'static str,
        detail: String,
    },
    BrokenParentChain {
        prev_number: u64,
        prev_hash: B256,
        curr_number: u64,
        curr_parent_hash: B256,
    },
    MissingBlock {
        block_number: u64,
    },
    InvalidAcceptanceMetadata(String),
    RpcError(String),
    TransportError(String),
    TlsConfigError(String),
}

impl fmt::Display for BlockFeedError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidUrl(msg) => write!(f, "invalid block feed url: {msg}"),
            Self::NonLoopbackRpcRejected(url) => {
                write!(
                    f,
                    "non-loopback RPC endpoint rejected (0 Alchemy CU invariant): {url}"
                )
            }
            Self::IoError(msg) => write!(f, "block feed io error: {msg}"),
            Self::SqliteError(msg) => write!(f, "block feed sqlite error: {msg}"),
            Self::JsonParseError(msg) => write!(f, "block feed json parse error: {msg}"),
            Self::InvalidHeaderField { field, detail } => {
                write!(f, "invalid header field `{field}`: {detail}")
            }
            Self::BrokenParentChain {
                prev_number,
                prev_hash,
                curr_number,
                curr_parent_hash,
            } => write!(
                f,
                "broken header parent chain: prev=({prev_number}, {prev_hash:#x}) != curr=({curr_number}, parent={curr_parent_hash:#x})"
            ),
            Self::MissingBlock { block_number } => {
                write!(f, "block {block_number} not found in fixture/rpc")
            }
            Self::InvalidAcceptanceMetadata(msg) => {
                write!(f, "invalid sealed acceptance metadata: {msg}")
            }
            Self::RpcError(msg) => write!(f, "block feed rpc error: {msg}"),
            Self::TransportError(msg) => write!(f, "block feed transport error: {msg}"),
            Self::TlsConfigError(msg) => write!(f, "block feed tls config error: {msg}"),
        }
    }
}

impl std::error::Error for BlockFeedError {}

/// Redacts an HTTP/HTTPS/WS/WSS URL strictly to `scheme://host[:port]` (strips credentials, path, query, fragment).
pub fn scrub_endpoint_url(raw: &str) -> String {
    let Ok(parsed) = Url::parse(raw.trim()) else {
        return "invalid-url".to_string();
    };
    let scheme = match parsed.scheme() {
        "http" => "http",
        "https" => "https",
        "ws" => "ws",
        "wss" => "wss",
        _ => "unknown",
    };
    let host = parsed.host_str().unwrap_or("unknown").to_ascii_lowercase();
    match parsed.port() {
        Some(port) => format!("{scheme}://{host}:{port}"),
        None => format!("{scheme}://{host}"),
    }
}

/// Returns `true` strictly for loopback endpoints (`127.0.0.1`, `localhost`, `::1`).
pub fn is_loopback_url(raw: &str) -> bool {
    let Ok(parsed) = Url::parse(raw.trim()) else {
        return false;
    };
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let lower = host.to_ascii_lowercase();
    lower == "127.0.0.1" || lower == "localhost" || lower == "::1" || lower == "[::1]"
}

/// Parses an Ethereum hex quantity (`0x...`) or base-10 integer string into `u64`.
pub fn parse_u64_quantity(raw: &str) -> Result<u64, String> {
    let trimmed = raw.trim();
    if let Some(hex_str) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        if hex_str.is_empty() {
            return Err("empty hex quantity".to_string());
        }
        u64::from_str_radix(hex_str, 16).map_err(|e| format!("invalid hex u64: {e}"))
    } else {
        trimmed
            .parse::<u64>()
            .map_err(|e| format!("invalid decimal u64: {e}"))
    }
}

/// Parses an Ethereum hex quantity (`0x...`) or base-10 integer string into `u128`.
pub fn parse_u128_quantity(raw: &str) -> Result<u128, String> {
    let trimmed = raw.trim();
    if let Some(hex_str) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        if hex_str.is_empty() {
            return Err("empty hex quantity".to_string());
        }
        u128::from_str_radix(hex_str, 16).map_err(|e| format!("invalid hex u128: {e}"))
    } else {
        trimmed
            .parse::<u128>()
            .map_err(|e| format!("invalid decimal u128: {e}"))
    }
}

/// Parses a 32-byte `0x`-prefixed hex hash into `B256`.
pub fn parse_b256(raw: &str) -> Result<B256, String> {
    let trimmed = raw.trim();
    let Some(hex_str) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    else {
        return Err("missing 0x prefix".to_string());
    };
    if hex_str.len() != 64 {
        return Err(format!("expected 64 hex chars, got {}", hex_str.len()));
    }
    let bytes = hex::decode(hex_str).map_err(|e| format!("invalid hex hash: {e}"))?;
    if bytes.len() != 32 {
        return Err(format!("expected 32 bytes, got {}", bytes.len()));
    }
    Ok(B256::from_slice(&bytes))
}

/// Parses a 20-byte `0x`-prefixed Ethereum address into `Address`.
pub fn parse_address_opt(raw: &str) -> Option<Address> {
    let trimmed = raw.trim();
    let hex_str = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))?;
    if hex_str.len() != 40 {
        return None;
    }
    let bytes = hex::decode(hex_str).ok()?;
    if bytes.len() != 20 {
        return None;
    }
    Some(Address::from_slice(&bytes))
}

fn value_to_u64(val: &Value, field: &'static str) -> Result<u64, BlockFeedError> {
    match val {
        Value::Number(n) => n
            .as_u64()
            .ok_or_else(|| BlockFeedError::InvalidHeaderField {
                field,
                detail: "non-u64 number".to_string(),
            }),
        Value::String(s) => parse_u64_quantity(s)
            .map_err(|detail| BlockFeedError::InvalidHeaderField { field, detail }),
        _ => Err(BlockFeedError::InvalidHeaderField {
            field,
            detail: "expected hex string or integer".to_string(),
        }),
    }
}

fn value_to_u128(val: &Value, field: &'static str) -> Result<u128, BlockFeedError> {
    match val {
        Value::Number(n) => n
            .as_u64()
            .map(u128::from)
            .ok_or_else(|| BlockFeedError::InvalidHeaderField {
                field,
                detail: "non-u64 integer".to_string(),
            }),
        Value::String(s) => parse_u128_quantity(s)
            .map_err(|detail| BlockFeedError::InvalidHeaderField { field, detail }),
        _ => Err(BlockFeedError::InvalidHeaderField {
            field,
            detail: "expected hex string or integer".to_string(),
        }),
    }
}

fn value_to_b256(val: &Value, field: &'static str) -> Result<B256, BlockFeedError> {
    let Some(s) = val.as_str() else {
        return Err(BlockFeedError::InvalidHeaderField {
            field,
            detail: "expected 0x-prefixed 32-byte hex string".to_string(),
        });
    };
    parse_b256(s).map_err(|detail| BlockFeedError::InvalidHeaderField { field, detail })
}

/// Parses an Ethereum block header JSON value (from Reth RPC, WS `newHeads`, JSONL, or SQLite `header_json`)
/// into the canonical `mev_contracts::BlockHeaderSummary`.
pub fn parse_eth_header_value(val: &Value) -> Result<BlockHeaderSummary, BlockFeedError> {
    let Some(obj) = val.as_object() else {
        return Err(BlockFeedError::InvalidHeaderField {
            field: "header",
            detail: "expected JSON object".to_string(),
        });
    };

    let number_val = obj
        .get("number")
        .ok_or_else(|| BlockFeedError::InvalidHeaderField {
            field: "number",
            detail: "missing field".to_string(),
        })?;
    let number = value_to_u64(number_val, "number")?;

    let hash_val = obj
        .get("hash")
        .ok_or_else(|| BlockFeedError::InvalidHeaderField {
            field: "hash",
            detail: "missing field".to_string(),
        })?;
    let hash = value_to_b256(hash_val, "hash")?;

    let parent_val = obj
        .get("parentHash")
        .or_else(|| obj.get("parent_hash"))
        .ok_or_else(|| BlockFeedError::InvalidHeaderField {
            field: "parentHash",
            detail: "missing field".to_string(),
        })?;
    let parent_hash = value_to_b256(parent_val, "parentHash")?;

    let ts_val = obj
        .get("timestamp")
        .or_else(|| obj.get("timestampSec"))
        .or_else(|| obj.get("timestamp_sec"))
        .ok_or_else(|| BlockFeedError::InvalidHeaderField {
            field: "timestamp",
            detail: "missing field".to_string(),
        })?;
    let timestamp_sec = value_to_u64(ts_val, "timestamp")?;

    let base_fee_per_gas_wei = match obj
        .get("baseFeePerGas")
        .or_else(|| obj.get("base_fee_per_gas"))
        .or_else(|| obj.get("baseFeePerGasWei"))
        .or_else(|| obj.get("base_fee_per_gas_wei"))
    {
        None | Some(Value::Null) => 0u128,
        Some(v) => value_to_u128(v, "baseFeePerGas")?,
    };

    let gas_limit = match obj.get("gasLimit").or_else(|| obj.get("gas_limit")) {
        Some(v) => value_to_u64(v, "gasLimit")?,
        None => {
            return Err(BlockFeedError::InvalidHeaderField {
                field: "gasLimit",
                detail: "missing field".to_string(),
            })
        }
    };

    let gas_used = match obj.get("gasUsed").or_else(|| obj.get("gas_used")) {
        Some(v) => value_to_u64(v, "gasUsed")?,
        None => {
            return Err(BlockFeedError::InvalidHeaderField {
                field: "gasUsed",
                detail: "missing field".to_string(),
            })
        }
    };

    let slot = match obj.get("slot") {
        None | Some(Value::Null) => None,
        Some(v) => Some(value_to_u64(v, "slot")?),
    };

    Ok(BlockHeaderSummary {
        number,
        hash,
        parent_hash,
        timestamp_sec,
        base_fee_per_gas_wei,
        gas_limit,
        gas_used,
        slot,
    })
}

/// Extended observed header details mirroring `blockscan-observed-header.ts` when full block JSON
/// with transactions/stateRoot is parsed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ObservedHeaderDetails {
    pub summary: BlockHeaderSummary,
    pub state_root: Option<B256>,
    pub transaction_hashes: Vec<B256>,
    pub top_level_targets: Vec<Address>,
}

/// Parses a full observed Ethereum block header along with `stateRoot`, transaction hashes,
/// and deduplicated sorted top-level transaction `to` targets (0 extra RPCs).
pub fn parse_observed_header_details(val: &Value) -> Result<ObservedHeaderDetails, BlockFeedError> {
    let summary = parse_eth_header_value(val)?;
    let obj = val.as_object();
    let state_root = obj
        .and_then(|o| o.get("stateRoot").or_else(|| o.get("state_root")))
        .and_then(Value::as_str)
        .and_then(|s| parse_b256(s).ok());

    let mut transaction_hashes = Vec::new();
    let mut targets = std::collections::BTreeSet::new();
    if let Some(txs) = obj.and_then(|o| o.get("transactions")).and_then(Value::as_array) {
        for tx in txs {
            if let Some(s) = tx.as_str() {
                if let Ok(h) = parse_b256(s) {
                    transaction_hashes.push(h);
                }
            } else if let Some(tx_obj) = tx.as_object() {
                if let Some(h) = tx_obj
                    .get("hash")
                    .and_then(Value::as_str)
                    .and_then(|s| parse_b256(s).ok())
                {
                    transaction_hashes.push(h);
                }
                if let Some(to) = tx_obj
                    .get("to")
                    .and_then(Value::as_str)
                    .and_then(parse_address_opt)
                {
                    targets.insert(to);
                }
            }
        }
    }

    Ok(ObservedHeaderDetails {
        summary,
        state_root,
        transaction_hashes,
        top_level_targets: targets.into_iter().collect(),
    })
}

/// Single parsed raw Server-Sent Event frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawSseEvent {
    pub event_type: String,
    pub data: String,
}

/// Incremental bounded byte-stream Server-Sent Events (SSE) parser.
///
/// Splits strictly on `\n` (`0x0A`) so multi-byte UTF-8 sequences are never torn across chunks.
#[derive(Debug, Default)]
pub struct SseFrameParser {
    buf: Vec<u8>,
    event_type: String,
    data_lines: Vec<String>,
}

impl SseFrameParser {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feeds raw bytes from an HTTP SSE response stream and returns all completed SSE frames.
    pub fn push_bytes(&mut self, chunk: &[u8]) -> Result<Vec<RawSseEvent>, BlockFeedError> {
        if self.buf.len().saturating_add(chunk.len()) > MAX_SSE_BUFFER_BYTES {
            return Err(BlockFeedError::TransportError(
                "sse line buffer exceeded 512 KiB limit".to_string(),
            ));
        }
        self.buf.extend_from_slice(chunk);

        let mut events = Vec::new();
        while let Some(nl_pos) = self.buf.iter().position(|&b| b == b'\n') {
            let line_end = if nl_pos > 0 && self.buf[nl_pos - 1] == b'\r' {
                nl_pos - 1
            } else {
                nl_pos
            };
            let line = String::from_utf8_lossy(&self.buf[..line_end]).into_owned();
            self.buf.drain(..=nl_pos);

            if line.is_empty() {
                if !self.data_lines.is_empty() {
                    let event_type = std::mem::take(&mut self.event_type);
                    let data = std::mem::take(&mut self.data_lines).join("\n");
                    events.push(RawSseEvent { event_type, data });
                } else {
                    self.event_type.clear();
                }
            } else if line.starts_with(':') {
                // SSE comment / keepalive ping line — ignore.
            } else if let Some(rest) = line.strip_prefix("event:") {
                self.event_type = rest.trim().to_string();
            } else if let Some(rest) = line.strip_prefix("data:") {
                let value = rest.strip_prefix(' ').unwrap_or(rest);
                self.data_lines.push(value.to_string());
            }
        }
        Ok(events)
    }
}

/// Parsed Consensus-Layer Beacon SSE `head` notification.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BeaconHeadSseEvent {
    pub slot: u64,
    pub block_root: B256,
    /// Optional explicit EL block hash when supplied by an extended/mock Beacon endpoint.
    pub execution_block_hash: Option<B256>,
    pub execution_optimistic: bool,
    /// Optional inline EL header when embedded directly in the Beacon SSE `data` payload.
    pub inline_header: Option<BlockHeaderSummary>,
}

/// Attempts to parse a `RawSseEvent` as a Beacon `head` event (`GET /eth/v1/events?topics=head`).
pub fn parse_beacon_head_sse_event(raw: &RawSseEvent) -> Option<BeaconHeadSseEvent> {
    if !raw.event_type.is_empty() && raw.event_type != "head" {
        return None;
    }
    let parsed: Value = serde_json::from_str(&raw.data).ok()?;
    let obj = parsed.as_object()?;

    let slot = value_to_u64(obj.get("slot")?, "slot").ok()?;
    if slot == 0 {
        return None;
    }

    let block_root = obj
        .get("block")
        .and_then(Value::as_str)
        .and_then(|s| parse_b256(s).ok())
        .or_else(|| {
            obj.get("hash")
                .and_then(Value::as_str)
                .and_then(|s| parse_b256(s).ok())
        })?;

    let execution_block_hash = obj
        .get("execution_block_hash")
        .or_else(|| obj.get("executionBlockHash"))
        .or_else(|| obj.get("block_hash"))
        .or_else(|| obj.get("blockHash"))
        .and_then(Value::as_str)
        .and_then(|s| parse_b256(s).ok());

    let execution_optimistic = obj
        .get("execution_optimistic")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    // Check if full EL header fields were embedded directly in `header` or at top level.
    let inline_header = obj
        .get("header")
        .and_then(|v| parse_eth_header_value(v).ok())
        .or_else(|| parse_eth_header_value(&parsed).ok())
        .map(|mut h| {
            if h.slot.is_none() {
                h.slot = Some(slot);
            }
            h
        });

    Some(BeaconHeadSseEvent {
        slot,
        block_root,
        execution_block_hash,
        execution_optimistic,
        inline_header,
    })
}

/// Fetches an EL block header by hash via JSON-RPC `eth_getBlockByHash([hash, false])`
/// using pure-Rust `reqwest` (`rustls-tls`, ZERO OpenSSL).
pub async fn fetch_eth_header_by_hash(
    client: &reqwest::Client,
    rpc_url: &str,
    block_hash: B256,
    slot_hint: Option<u64>,
) -> Result<Option<BlockHeaderSummary>, BlockFeedError> {
    let hash_hex = format!("{block_hash:#x}");
    let payload = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "eth_getBlockByHash",
        "params": [hash_hex, false],
    });
    let header_opt = post_eth_header_rpc(client, rpc_url, &payload, slot_hint).await?;
    if let Some(ref h) = header_opt {
        if h.hash != block_hash {
            return Err(BlockFeedError::RpcError(format!(
                "eth_getBlockByHash returned mismatched hash: expected {block_hash:#x}, got {:#x}",
                h.hash
            )));
        }
    }
    Ok(header_opt)
}

/// Fetches an EL block header by block number (or `"latest"` when `None`) via JSON-RPC
/// `eth_getBlockByNumber([tag, false])` using pure-Rust `reqwest` (`rustls-tls`, ZERO OpenSSL).
pub async fn fetch_eth_header_by_number(
    client: &reqwest::Client,
    rpc_url: &str,
    block_number: Option<u64>,
    slot_hint: Option<u64>,
) -> Result<Option<BlockHeaderSummary>, BlockFeedError> {
    let tag = match block_number {
        Some(n) => format!("0x{n:x}"),
        None => "latest".to_string(),
    };
    let payload = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "eth_getBlockByNumber",
        "params": [tag, false],
    });
    let header_opt = post_eth_header_rpc(client, rpc_url, &payload, slot_hint).await?;
    if let (Some(expected), Some(ref h)) = (block_number, &header_opt) {
        if h.number != expected {
            return Err(BlockFeedError::RpcError(format!(
                "eth_getBlockByNumber returned mismatched block number: expected {expected}, got {}",
                h.number
            )));
        }
    }
    Ok(header_opt)
}

async fn post_eth_header_rpc(
    client: &reqwest::Client,
    rpc_url: &str,
    payload: &Value,
    slot_hint: Option<u64>,
) -> Result<Option<BlockHeaderSummary>, BlockFeedError> {
    let safe_url = scrub_endpoint_url(rpc_url);
    let resp = client
        .post(rpc_url)
        .json(payload)
        .send()
        .await
        .map_err(|_| BlockFeedError::TransportError(format!("json-rpc request failed ({safe_url})")))?;

    let status = resp.status();
    if !status.is_success() {
        return Err(BlockFeedError::RpcError(format!(
            "json-rpc HTTP {} ({safe_url})",
            status.as_u16()
        )));
    }

    let body: Value = resp
        .json()
        .await
        .map_err(|_| BlockFeedError::JsonParseError(format!("invalid json-rpc body ({safe_url})")))?;

    let Some(obj) = body.as_object() else {
        return Err(BlockFeedError::RpcError(format!(
            "invalid json-rpc envelope ({safe_url})"
        )));
    };
    if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return Err(BlockFeedError::RpcError(format!(
            "unexpected jsonrpc version ({safe_url})"
        )));
    }
    if let Some(err_val) = obj.get("error") {
        let code = err_val
            .get("code")
            .and_then(Value::as_i64)
            .unwrap_or(-32000);
        return Err(BlockFeedError::RpcError(format!(
            "json-rpc error code {code} ({safe_url})"
        )));
    }

    let Some(result) = obj.get("result") else {
        return Err(BlockFeedError::RpcError(format!(
            "missing json-rpc result ({safe_url})"
        )));
    };
    if result.is_null() {
        return Ok(None);
    }

    let mut header = parse_eth_header_value(result)?;
    if header.slot.is_none() {
        header.slot = slot_hint;
    }
    Ok(Some(header))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sse_parser_handles_chunked_crlf_comments_and_multiline_data() {
        let mut parser = SseFrameParser::new();
        let part1 = b": keepalive\r\nevent: head\r\ndata: {\"slot\":\"101\",";
        let part2 = b"\r\ndata: \"block\":\"0x1111111111111111111111111111111111111111111111111111111111111111\"}\r\n\r\n";

        let out1 = parser.push_bytes(part1).unwrap_or_default();
        assert!(out1.is_empty());

        let out2 = parser.push_bytes(part2).unwrap_or_default();
        assert_eq!(out2.len(), 1);
        assert_eq!(out2[0].event_type, "head");
        let parsed = parse_beacon_head_sse_event(&out2[0]);
        assert!(parsed.is_some());
        if let Some(ev) = parsed {
            assert_eq!(ev.slot, 101);
            assert_eq!(ev.block_root, B256::repeat_byte(0x11));
        }
    }

    #[test]
    fn scrub_and_loopback_validation_hide_secrets() {
        assert_eq!(
            scrub_endpoint_url("https://user:secret@eth-mainnet.g.alchemy.com/v2/my_secret_key?token=abc"),
            "https://eth-mainnet.g.alchemy.com"
        );
        assert!(is_loopback_url("http://127.0.0.1:8545"));
        assert!(is_loopback_url("ws://localhost:8546"));
        assert!(is_loopback_url("http://[::1]:5052"));
        assert!(!is_loopback_url("https://eth-mainnet.g.alchemy.com/v2/abc"));
    }
}
