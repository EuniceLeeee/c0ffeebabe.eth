//! Canonical zstd-compressed streaming raw-wire `InputJournal` (`input-journal.zst`).
//!
//! Records ONLY non-reconstructible external ingress at the network boundary BEFORE any decoding:
//! - Builder PropAMM state-stream raw WS frames + connect/disconnect
//! - Public mempool raw WS frames + hash-only `eth_getTransactionByHash` raw JSON responses + connect/disconnect
//! - MEV-Share raw SSE frames/chunks + connect/disconnect
//! - MEV-Blocker raw WS/SSE frames + connect/disconnect
//! - Servo raw WS frames + connect/disconnect
//! - Claim raw WS log frames + connect/disconnect
//! - Block feed raw `newHeads` WS / Beacon SSE frames + `HeadArrival` metadata + connect/disconnect
//!
//! ## Wire Format
//!
//! The file consists of one or more concatenated independent zstd frames (each flushed/closed
//! periodically by [`AsyncInputJournalWriter`] or on clean shutdown), so even an unclosed/crashed
//! live run yields every previously committed frame cleanly via graceful truncated-tail handling.
//!
//! Inside the decompressed byte stream:
//! 1. **File header (first frame)**:
//!    `[magic: 8B = b"MEVINJ01"][version: u16 LE = 1][flags: u16 LE = 0]`
//!    followed by `[header_json_len: u32 LE][header_crc32: u32 LE][header_json_bytes]`.
//! 2. **Sequential length-prefixed event records**:
//!    `[frame_len: u32 LE][crc32: u32 LE][body: frame_len bytes]`
//!    where `crc32` is standard IEEE CRC-32 over `body`, and `body` is:
//!    - `mono_ns: u64 LE` (monotonic nanoseconds from writer start or process anchor)
//!    - `wall_ms: u64 LE` (wall-clock UNIX milliseconds at network arrival)
//!    - `source_tag: u8`
//!    - `stream_name_len: u16 LE` + `stream_name_utf8` (empty except `StateStream`)
//!    - `kind_tag: u8`
//!    - `kind_extra_len: u32 LE` + `kind_extra_bytes` (for `HeadArrival`: 80B packed
//!      `block_number:u64 LE | block_hash:32B | parent_hash:32B | timestamp:u64 LE`; empty otherwise)
//!    - `payload_len: u32 LE` + `payload_bytes`

#![forbid(unsafe_code)]

use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use alloy_primitives::B256;
use serde::{Deserialize, Serialize};
use url::Url;

use crate::exec_types::FeeRecipientSpec;
use crate::state_stream::StateStreamEndpointConfig;

/// 8-byte magic prefix inside the decompressed InputJournal stream.
pub const INPUT_JOURNAL_MAGIC: [u8; 8] = *b"MEVINJ01";

/// Current binary framing format version.
pub const INPUT_JOURNAL_FORMAT_VERSION: u16 = 1;

/// Default zstd compression level (level 1: fast streaming compression suitable for hot IO thread).
pub const DEFAULT_INPUT_JOURNAL_ZSTD_LEVEL: i32 = 1;

/// Default bounded channel capacity for [`AsyncInputJournalWriter`].
pub const DEFAULT_INPUT_JOURNAL_CHANNEL_CAP: usize = 16_384;

/// Default max records buffered inside a single zstd frame before finishing the frame for crash safety.
pub const DEFAULT_INPUT_JOURNAL_FRAME_RECORDS: usize = 256;

/// Default max interval before finishing/flushing an open zstd frame for crash safety.
pub const DEFAULT_INPUT_JOURNAL_FLUSH_INTERVAL: Duration = Duration::from_millis(250);

/// Hard cap on a single record body (64 MiB) to reject corrupted length prefixes fail-closed.
pub const MAX_INPUT_JOURNAL_RECORD_BYTES: usize = 64 * 1024 * 1024;

/// Hard cap on the serialized header JSON (8 MiB).
pub const MAX_INPUT_JOURNAL_HEADER_BYTES: usize = 8 * 1024 * 1024;

/// Standard IEEE CRC-32 (polynomial `0xEDB88320`, reflected), pure safe Rust with zero unsafe code.
fn crc32_ieee(bytes: &[u8]) -> u32 {
    const TABLE: [u32; 256] = {
        let mut table = [0u32; 256];
        let mut i = 0u32;
        while i < 256 {
            let mut c = i;
            let mut bit = 0;
            while bit < 8 {
                c = if (c & 1) != 0 {
                    0xEDB8_8320 ^ (c >> 1)
                } else {
                    c >> 1
                };
                bit += 1;
            }
            table[i as usize] = c;
            i += 1;
        }
        table
    };

    let mut crc = 0xFFFF_FFFFu32;
    for &b in bytes {
        let idx = ((crc ^ u32::from(b)) & 0xFF) as usize;
        crc = TABLE[idx] ^ (crc >> 8);
    }
    !crc
}

/// Scrubs a WebSocket URL strictly to `scheme://host[:port]`, stripping userinfo, path,
/// query tokens, and fragments so secrets NEVER leak into `input-journal.zst`.
pub fn scrub_state_stream_ws_url(raw: &str) -> String {
    let Ok(parsed) = Url::parse(raw.trim()) else {
        return "wss://invalid-url".to_string();
    };
    let scheme = match parsed.scheme() {
        "ws" => "ws",
        "http" => "http",
        "https" => "https",
        _ => "wss",
    };
    let host = parsed.host_str().unwrap_or("unknown").to_ascii_lowercase();
    match parsed.port() {
        Some(port) => format!("{scheme}://{host}:{port}"),
        None => format!("{scheme}://{host}"),
    }
}

/// Secret-scrubbed representation of [`StateStreamEndpointConfig`] persisted in the InputJournal
/// header so replay can reconstruct identical stream decoders without storing credentials or tokens.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrubbedStateStreamEndpointConfig {
    pub stream_name: String,
    /// Scheme + host[:port] only (userinfo, path, query, and auth headers stripped).
    pub scrubbed_ws_url: String,
    pub fee_recipient_spec: FeeRecipientSpec,
    pub venue_ttl_ms: u64,
    pub strict_wire_protocol: bool,
}

impl ScrubbedStateStreamEndpointConfig {
    /// Scrubs all credentials/headers/query tokens from a live [`StateStreamEndpointConfig`].
    pub fn from_endpoint(cfg: &StateStreamEndpointConfig) -> Self {
        Self {
            stream_name: cfg.stream_name.clone(),
            scrubbed_ws_url: scrub_state_stream_ws_url(&cfg.ws_url),
            fee_recipient_spec: cfg.fee_recipient_spec,
            venue_ttl_ms: cfg.venue_ttl_ms,
            strict_wire_protocol: cfg.strict_wire_protocol,
        }
    }

    /// Reconstructs a replay-safe [`StateStreamEndpointConfig`] with empty `ws_headers` and the
    /// scrubbed `scheme://host[:port]` URL (preserves stream name, fee recipient, TTL, and wire protocol).
    pub fn to_replay_endpoint_config(&self) -> StateStreamEndpointConfig {
        StateStreamEndpointConfig {
            stream_name: self.stream_name.clone(),
            ws_url: self.scrubbed_ws_url.clone(),
            ws_headers: Default::default(),
            fee_recipient_spec: self.fee_recipient_spec,
            venue_ttl_ms: self.venue_ttl_ms,
            strict_wire_protocol: self.strict_wire_protocol,
        }
    }
}

/// Run identity & immutable stream configuration written as the InputJournal file header.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputJournalHeader {
    pub schema_version: u16,
    pub run_id: String,
    pub chain_id: u64,
    pub git_sha: String,
    pub release_sha256: String,
    pub config_hash: String,
    pub ready_dir_hash: String,
    /// Wall-clock UNIX ms when the journal was opened (anchor before first record).
    pub anchor_wall_ms: u64,
    /// Monotonic nanosecond anchor corresponding to `anchor_wall_ms` (typically `0`).
    pub anchor_mono_ns: u64,
    /// Scrubbed PropAMM state-stream endpoint configs so replay builds identical decoders.
    #[serde(default)]
    pub state_stream_endpoints: Vec<ScrubbedStateStreamEndpointConfig>,
    /// Protected addresses passed to `StateStreamIngressSlot` (non-secret contract/EOA list).
    #[serde(default)]
    pub protected_addresses: Vec<String>,
}

impl InputJournalHeader {
    /// Creates a new v1 header with scrubbed state-stream endpoints.
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        run_id: impl Into<String>,
        chain_id: u64,
        git_sha: impl Into<String>,
        release_sha256: impl Into<String>,
        config_hash: impl Into<String>,
        ready_dir_hash: impl Into<String>,
        anchor_wall_ms: u64,
        endpoints: &[StateStreamEndpointConfig],
        protected_addresses: Vec<String>,
    ) -> Self {
        Self {
            schema_version: INPUT_JOURNAL_FORMAT_VERSION,
            run_id: run_id.into(),
            chain_id,
            git_sha: git_sha.into(),
            release_sha256: release_sha256.into(),
            config_hash: config_hash.into(),
            ready_dir_hash: ready_dir_hash.into(),
            anchor_wall_ms,
            anchor_mono_ns: 0,
            state_stream_endpoints: endpoints
                .iter()
                .map(ScrubbedStateStreamEndpointConfig::from_endpoint)
                .collect(),
            protected_addresses,
        }
    }
}

/// Logical ingress source for a raw journal record.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(tag = "type", content = "streamName", rename_all = "snake_case")]
pub enum InputJournalSource {
    /// Builder PropAMM WS stream (e.g. `"bombora"`, `"titan-eu"`).
    StateStream(String),
    /// Public mempool Reth WS (plus hash-only `eth_getTransactionByHash` JSON responses).
    PublicMempool,
    /// Flashbots MEV-Share SSE stream.
    MevShare,
    /// MEV-Blocker WS or SSE stream.
    MevBlocker,
    /// Servo WS stream.
    Servo,
    /// Claim Reth logs WS stream.
    Claim,
    /// Reth `newHeads` WebSocket block feed.
    BlockFeedNewHeads,
    /// Beacon node head SSE block feed.
    BlockFeedBeaconSse,
    /// Canonical deduplicated head arrival funnel (`LiveSharedState::publish_header`).
    BlockHeadArrival,
}

impl InputJournalSource {
    const TAG_STATE_STREAM: u8 = 1;
    const TAG_PUBLIC_MEMPOOL: u8 = 2;
    const TAG_MEV_SHARE: u8 = 3;
    const TAG_MEV_BLOCKER: u8 = 4;
    const TAG_SERVO: u8 = 5;
    const TAG_CLAIM: u8 = 6;
    const TAG_BLOCK_FEED_NEW_HEADS: u8 = 7;
    const TAG_BLOCK_FEED_BEACON_SSE: u8 = 8;
    const TAG_BLOCK_HEAD_ARRIVAL: u8 = 9;

    fn encode(&self, out: &mut Vec<u8>) -> Result<(), String> {
        match self {
            Self::StateStream(name) => {
                let name_bytes = name.as_bytes();
                let len = u16::try_from(name_bytes.len())
                    .map_err(|_| format!("state_stream name too long: {} bytes", name_bytes.len()))?;
                out.push(Self::TAG_STATE_STREAM);
                out.extend_from_slice(&len.to_le_bytes());
                out.extend_from_slice(name_bytes);
            }
            Self::PublicMempool => {
                out.push(Self::TAG_PUBLIC_MEMPOOL);
                out.extend_from_slice(&0u16.to_le_bytes());
            }
            Self::MevShare => {
                out.push(Self::TAG_MEV_SHARE);
                out.extend_from_slice(&0u16.to_le_bytes());
            }
            Self::MevBlocker => {
                out.push(Self::TAG_MEV_BLOCKER);
                out.extend_from_slice(&0u16.to_le_bytes());
            }
            Self::Servo => {
                out.push(Self::TAG_SERVO);
                out.extend_from_slice(&0u16.to_le_bytes());
            }
            Self::Claim => {
                out.push(Self::TAG_CLAIM);
                out.extend_from_slice(&0u16.to_le_bytes());
            }
            Self::BlockFeedNewHeads => {
                out.push(Self::TAG_BLOCK_FEED_NEW_HEADS);
                out.extend_from_slice(&0u16.to_le_bytes());
            }
            Self::BlockFeedBeaconSse => {
                out.push(Self::TAG_BLOCK_FEED_BEACON_SSE);
                out.extend_from_slice(&0u16.to_le_bytes());
            }
            Self::BlockHeadArrival => {
                out.push(Self::TAG_BLOCK_HEAD_ARRIVAL);
                out.extend_from_slice(&0u16.to_le_bytes());
            }
        }
        Ok(())
    }

    fn decode(buf: &[u8], cursor: &mut usize) -> Result<Self, String> {
        let tag = read_u8(buf, cursor, "source_tag")?;
        let name_len = usize::from(read_u16_le(buf, cursor, "stream_name_len")?);
        let name_bytes = read_slice(buf, cursor, name_len, "stream_name")?;
        match tag {
            Self::TAG_STATE_STREAM => {
                let name = std::str::from_utf8(name_bytes)
                    .map_err(|e| format!("invalid UTF-8 state_stream name: {e}"))?
                    .to_string();
                Ok(Self::StateStream(name))
            }
            Self::TAG_PUBLIC_MEMPOOL => Ok(Self::PublicMempool),
            Self::TAG_MEV_SHARE => Ok(Self::MevShare),
            Self::TAG_MEV_BLOCKER => Ok(Self::MevBlocker),
            Self::TAG_SERVO => Ok(Self::Servo),
            Self::TAG_CLAIM => Ok(Self::Claim),
            Self::TAG_BLOCK_FEED_NEW_HEADS => Ok(Self::BlockFeedNewHeads),
            Self::TAG_BLOCK_FEED_BEACON_SSE => Ok(Self::BlockFeedBeaconSse),
            Self::TAG_BLOCK_HEAD_ARRIVAL => Ok(Self::BlockHeadArrival),
            other => Err(format!("unknown InputJournalSource tag {other}")),
        }
    }
}

/// Wire payload / lifecycle kind for an [`InputJournalRecord`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum InputJournalRecordKind {
    /// Raw WebSocket UTF-8 text message (`Message::Text`).
    WsText,
    /// Raw WebSocket binary frame (`Message::Binary`).
    WsBinary,
    /// Raw Server-Sent Events (SSE) byte chunk or framed event payload.
    SseChunk,
    /// Raw JSON response body from `eth_getTransactionByHash` (hash-only public mempool fallback).
    RpcTxByHashJson,
    /// Canonical head arrival metadata recorded at `LiveSharedState::publish_header` before dedup.
    HeadArrival {
        block_number: u64,
        block_hash: B256,
        parent_hash: B256,
        timestamp: u64,
    },
    /// Stream / transport connected (optional UTF-8 detail in `payload`).
    Connect,
    /// Stream / transport disconnected (optional UTF-8 reason in `payload`).
    Disconnect,
}

impl InputJournalRecordKind {
    const TAG_WS_TEXT: u8 = 1;
    const TAG_WS_BINARY: u8 = 2;
    const TAG_SSE_CHUNK: u8 = 3;
    const TAG_RPC_TX_BY_HASH_JSON: u8 = 4;
    const TAG_HEAD_ARRIVAL: u8 = 5;
    const TAG_CONNECT: u8 = 6;
    const TAG_DISCONNECT: u8 = 7;

    const HEAD_ARRIVAL_EXTRA_LEN: u32 = 8 + 32 + 32 + 8;

    fn encode(&self, out: &mut Vec<u8>) {
        match self {
            Self::WsText => {
                out.push(Self::TAG_WS_TEXT);
                out.extend_from_slice(&0u32.to_le_bytes());
            }
            Self::WsBinary => {
                out.push(Self::TAG_WS_BINARY);
                out.extend_from_slice(&0u32.to_le_bytes());
            }
            Self::SseChunk => {
                out.push(Self::TAG_SSE_CHUNK);
                out.extend_from_slice(&0u32.to_le_bytes());
            }
            Self::RpcTxByHashJson => {
                out.push(Self::TAG_RPC_TX_BY_HASH_JSON);
                out.extend_from_slice(&0u32.to_le_bytes());
            }
            Self::HeadArrival {
                block_number,
                block_hash,
                parent_hash,
                timestamp,
            } => {
                out.push(Self::TAG_HEAD_ARRIVAL);
                out.extend_from_slice(&Self::HEAD_ARRIVAL_EXTRA_LEN.to_le_bytes());
                out.extend_from_slice(&block_number.to_le_bytes());
                out.extend_from_slice(block_hash.as_slice());
                out.extend_from_slice(parent_hash.as_slice());
                out.extend_from_slice(&timestamp.to_le_bytes());
            }
            Self::Connect => {
                out.push(Self::TAG_CONNECT);
                out.extend_from_slice(&0u32.to_le_bytes());
            }
            Self::Disconnect => {
                out.push(Self::TAG_DISCONNECT);
                out.extend_from_slice(&0u32.to_le_bytes());
            }
        }
    }

    fn decode(buf: &[u8], cursor: &mut usize) -> Result<Self, String> {
        let tag = read_u8(buf, cursor, "kind_tag")?;
        let extra_len = read_u32_le(buf, cursor, "kind_extra_len")? as usize;
        let extra = read_slice(buf, cursor, extra_len, "kind_extra")?;
        match tag {
            Self::TAG_WS_TEXT => Ok(Self::WsText),
            Self::TAG_WS_BINARY => Ok(Self::WsBinary),
            Self::TAG_SSE_CHUNK => Ok(Self::SseChunk),
            Self::TAG_RPC_TX_BY_HASH_JSON => Ok(Self::RpcTxByHashJson),
            Self::TAG_HEAD_ARRIVAL => {
                if extra.len() != Self::HEAD_ARRIVAL_EXTRA_LEN as usize {
                    return Err(format!(
                        "invalid HeadArrival extra length {} (expected {})",
                        extra.len(),
                        Self::HEAD_ARRIVAL_EXTRA_LEN
                    ));
                }
                let block_number = u64::from_le_bytes(extra[0..8].try_into().unwrap());
                let block_hash = B256::from_slice(&extra[8..40]);
                let parent_hash = B256::from_slice(&extra[40..72]);
                let timestamp = u64::from_le_bytes(extra[72..80].try_into().unwrap());
                Ok(Self::HeadArrival {
                    block_number,
                    block_hash,
                    parent_hash,
                    timestamp,
                })
            }
            Self::TAG_CONNECT => Ok(Self::Connect),
            Self::TAG_DISCONNECT => Ok(Self::Disconnect),
            other => Err(format!("unknown InputJournalRecordKind tag {other}")),
        }
    }
}

/// Single timestamped raw ingress event stored in `input-journal.zst`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputJournalRecord {
    pub mono_ns: u64,
    pub wall_ms: u64,
    pub source: InputJournalSource,
    pub kind: InputJournalRecordKind,
    pub payload: Vec<u8>,
}

impl InputJournalRecord {
    /// Encodes this record into `[frame_len:u32 LE][crc32:u32 LE][body]` bytes.
    pub fn encode_framed(&self) -> Result<Vec<u8>, String> {
        let mut body = Vec::with_capacity(32 + self.payload.len());
        body.extend_from_slice(&self.mono_ns.to_le_bytes());
        body.extend_from_slice(&self.wall_ms.to_le_bytes());
        self.source.encode(&mut body)?;
        self.kind.encode(&mut body);
        let payload_len = u32::try_from(self.payload.len())
            .map_err(|_| format!("InputJournal payload too large: {} bytes", self.payload.len()))?;
        body.extend_from_slice(&payload_len.to_le_bytes());
        body.extend_from_slice(&self.payload);

        if body.len() > MAX_INPUT_JOURNAL_RECORD_BYTES {
            return Err(format!(
                "InputJournal record body {} exceeds max {}",
                body.len(),
                MAX_INPUT_JOURNAL_RECORD_BYTES
            ));
        }
        let body_len = u32::try_from(body.len())
            .map_err(|_| format!("InputJournal body len overflow: {}", body.len()))?;
        let crc = crc32_ieee(&body);

        let mut framed = Vec::with_capacity(8 + body.len());
        framed.extend_from_slice(&body_len.to_le_bytes());
        framed.extend_from_slice(&crc.to_le_bytes());
        framed.extend_from_slice(&body);
        Ok(framed)
    }

    fn decode_body(body: &[u8]) -> Result<Self, String> {
        let mut cursor = 0usize;
        let mono_ns = read_u64_le(body, &mut cursor, "mono_ns")?;
        let wall_ms = read_u64_le(body, &mut cursor, "wall_ms")?;
        let source = InputJournalSource::decode(body, &mut cursor)?;
        let kind = InputJournalRecordKind::decode(body, &mut cursor)?;
        let payload_len = read_u32_le(body, &mut cursor, "payload_len")? as usize;
        let payload = read_slice(body, &mut cursor, payload_len, "payload")?.to_vec();
        if cursor != body.len() {
            return Err(format!(
                "InputJournal record has {} unexpected trailing bytes",
                body.len() - cursor
            ));
        }
        Ok(Self {
            mono_ns,
            wall_ms,
            source,
            kind,
            payload,
        })
    }
}

/// Summary of the first head arrival observed during metadata peek.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputJournalFirstBlock {
    pub block_number: u64,
    pub block_hash: B256,
    pub parent_hash: B256,
    pub timestamp: u64,
    pub arrival_mono_ns: u64,
    pub arrival_wall_ms: u64,
}

/// Lightweight metadata extracted from the front of `input-journal.zst` without loading all events.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputJournalMetadataPeek {
    pub header: InputJournalHeader,
    /// `wall_ms` of the very first event record (if any record exists).
    pub first_record_wall_ms: Option<u64>,
    /// `mono_ns` of the very first event record (if any record exists).
    pub first_record_mono_ns: Option<u64>,
    /// First `HeadArrival` record observed in the journal (used to anchor replay L0 cold start).
    pub first_block: Option<InputJournalFirstBlock>,
    /// Effective replay start wall-clock ms: `first_record_wall_ms.unwrap_or(header.anchor_wall_ms)`.
    pub start_wall_ms: u64,
    /// `true` if a truncated/unclosed zstd tail was encountered while peeking.
    pub truncated_tail: bool,
}

/// Tuning options for [`AsyncInputJournalWriter`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InputJournalWriterConfig {
    /// Bounded mpsc channel capacity (default: `16_384`).
    pub channel_capacity: usize,
    /// zstd compression level (default: `1`).
    pub zstd_level: i32,
    /// Finish & flush the current zstd frame after this many records (default: `256`).
    pub frame_flush_records: usize,
    /// Finish & flush an open zstd frame after this idle/batch interval (default: `250 ms`).
    pub frame_flush_interval: Duration,
}

impl Default for InputJournalWriterConfig {
    fn default() -> Self {
        Self {
            channel_capacity: DEFAULT_INPUT_JOURNAL_CHANNEL_CAP,
            zstd_level: DEFAULT_INPUT_JOURNAL_ZSTD_LEVEL,
            frame_flush_records: DEFAULT_INPUT_JOURNAL_FRAME_RECORDS,
            frame_flush_interval: DEFAULT_INPUT_JOURNAL_FLUSH_INTERVAL,
        }
    }
}

/// Snapshot of runtime counters reported by [`AsyncInputJournalWriter`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputJournalWriterStats {
    pub records_enqueued: u64,
    pub records_written: u64,
    pub records_dropped_overflow: u64,
    pub records_dropped_closed: u64,
    pub io_errors: u64,
    pub frames_flushed: u64,
}

enum JournalWriterCmd {
    Record(InputJournalRecord),
    Flush(mpsc::SyncSender<Result<(), String>>),
    Close(mpsc::SyncSender<Result<(), String>>),
}

struct SharedWriterCounters {
    records_enqueued: AtomicU64,
    records_written: AtomicU64,
    records_dropped_overflow: AtomicU64,
    records_dropped_closed: AtomicU64,
    io_errors: AtomicU64,
    frames_flushed: AtomicU64,
    error_messages: Mutex<Vec<String>>,
}

impl SharedWriterCounters {
    fn new() -> Self {
        Self {
            records_enqueued: AtomicU64::new(0),
            records_written: AtomicU64::new(0),
            records_dropped_overflow: AtomicU64::new(0),
            records_dropped_closed: AtomicU64::new(0),
            io_errors: AtomicU64::new(0),
            frames_flushed: AtomicU64::new(0),
            error_messages: Mutex::new(Vec::new()),
        }
    }

    fn record_error(&self, msg: String) {
        self.io_errors.fetch_add(1, Ordering::Relaxed);
        let mut guard = self
            .error_messages
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if guard.len() < 64 {
            guard.push(msg);
        }
    }

    fn snapshot(&self) -> InputJournalWriterStats {
        InputJournalWriterStats {
            records_enqueued: self.records_enqueued.load(Ordering::Relaxed),
            records_written: self.records_written.load(Ordering::Relaxed),
            records_dropped_overflow: self.records_dropped_overflow.load(Ordering::Relaxed),
            records_dropped_closed: self.records_dropped_closed.load(Ordering::Relaxed),
            io_errors: self.io_errors.load(Ordering::Relaxed),
            frames_flushed: self.frames_flushed.load(Ordering::Relaxed),
        }
    }
}

/// Encodes the canonical file header bytes written at the start of frame 0.
fn encode_header_bytes(header: &InputJournalHeader) -> Result<Vec<u8>, String> {
    let json = serde_json::to_vec(header)
        .map_err(|e| format!("serialize InputJournalHeader failed: {e}"))?;
    if json.len() > MAX_INPUT_JOURNAL_HEADER_BYTES {
        return Err(format!(
            "InputJournalHeader JSON {} bytes exceeds max {}",
            json.len(),
            MAX_INPUT_JOURNAL_HEADER_BYTES
        ));
    }
    let json_len = u32::try_from(json.len())
        .map_err(|_| format!("InputJournalHeader length overflow: {}", json.len()))?;
    let crc = crc32_ieee(&json);

    let mut out = Vec::with_capacity(12 + 8 + json.len());
    out.extend_from_slice(&INPUT_JOURNAL_MAGIC);
    out.extend_from_slice(&INPUT_JOURNAL_FORMAT_VERSION.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes()); // reserved flags
    out.extend_from_slice(&json_len.to_le_bytes());
    out.extend_from_slice(&crc.to_le_bytes());
    out.extend_from_slice(&json);
    Ok(out)
}

/// Writes one complete zstd frame containing `raw_bytes` to `file` and flushes the OS file handle.
fn write_zstd_frame(file: &mut File, level: i32, raw_bytes: &[u8]) -> io::Result<()> {
    if raw_bytes.is_empty() {
        return Ok(());
    }
    let mut encoder = zstd::stream::write::Encoder::new(&mut *file, level)?;
    encoder.include_checksum(true)?;
    encoder.write_all(raw_bytes)?;
    encoder.finish()?;
    file.flush()
}

fn open_journal_file(path: &Path) -> Result<File, String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| {
                format!(
                    "create InputJournal parent dir '{}' failed: {e}",
                    parent.display()
                )
            })?;
        }
    }
    let mut opts = OpenOptions::new();
    opts.create(true).write(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
        .map_err(|e| format!("open InputJournal '{}' failed: {e}", path.display()))
}

/// Non-blocking bounded-channel zstd writer for `input-journal.zst`.
///
/// Modeled on `AsyncOrderflowPayloadsWriter`:
/// - Zero blocking on the hot network ingress path (`try_send` only; overflow increments
///   `records_dropped_overflow` instead of stalling WS/SSE tasks).
/// - Dedicated background IO thread compresses batched records into independent zstd frames
///   (every `frame_flush_records` or `frame_flush_interval`), guaranteeing crash-safe readability
///   of every flushed frame even if the live process crashes without closing cleanly.
/// - Clean `flush()` and idempotent `flush_and_close()` / `Drop` drain all queued records and join
///   the background thread.
pub struct AsyncInputJournalWriter {
    path: PathBuf,
    origin_instant: Instant,
    tx: Mutex<Option<mpsc::SyncSender<JournalWriterCmd>>>,
    worker: Mutex<Option<JoinHandle<()>>>,
    closed: AtomicBool,
    counters: Arc<SharedWriterCounters>,
}

impl AsyncInputJournalWriter {
    /// Opens `path` (creating parent dirs, `0600` on Unix), writes the header frame synchronously
    /// so metadata peek is immediately valid, and spawns the background zstd IO thread.
    pub fn open(
        path: impl AsRef<Path>,
        header: InputJournalHeader,
        config: InputJournalWriterConfig,
    ) -> Result<Self, String> {
        let path_buf = path.as_ref().to_path_buf();
        let mut file = open_journal_file(&path_buf)?;
        let header_bytes = encode_header_bytes(&header)?;
        write_zstd_frame(&mut file, config.zstd_level, &header_bytes).map_err(|e| {
            format!(
                "write InputJournal header frame to '{}' failed: {e}",
                path_buf.display()
            )
        })?;

        let cap = config.channel_capacity.max(1);
        let flush_records = config.frame_flush_records.max(1);
        let flush_interval = if config.frame_flush_interval.is_zero() {
            Duration::from_millis(50)
        } else {
            config.frame_flush_interval
        };
        let zstd_level = config.zstd_level;

        let (tx, rx) = mpsc::sync_channel::<JournalWriterCmd>(cap);
        let counters = Arc::new(SharedWriterCounters::new());
        counters.frames_flushed.fetch_add(1, Ordering::Relaxed);
        let counters_thread = Arc::clone(&counters);
        let path_display = path_buf.display().to_string();

        let handle = thread::Builder::new()
            .name("mev-input-journal-io".into())
            .spawn(move || {
                let mut raw_batch = Vec::<u8>::with_capacity(64 * 1024);
                let mut batch_records = 0usize;
                let mut last_err: Option<String> = None;

                let flush_batch = |file: &mut File,
                                   raw_batch: &mut Vec<u8>,
                                   batch_records: &mut usize,
                                   last_err: &mut Option<String>|
                 -> Result<(), String> {
                    if raw_batch.is_empty() {
                        return match last_err.clone() {
                            Some(err) => Err(err),
                            None => Ok(()),
                        };
                    }
                    let count = *batch_records as u64;
                    let res = write_zstd_frame(file, zstd_level, raw_batch);
                    raw_batch.clear();
                    *batch_records = 0;
                    match res {
                        Ok(()) => {
                            counters_thread
                                .records_written
                                .fetch_add(count, Ordering::Relaxed);
                            counters_thread
                                .frames_flushed
                                .fetch_add(1, Ordering::Relaxed);
                            match last_err.clone() {
                                Some(err) => Err(err),
                                None => Ok(()),
                            }
                        }
                        Err(e) => {
                            let msg = format!("write zstd frame to '{path_display}' failed: {e}");
                            counters_thread.record_error(msg.clone());
                            *last_err = Some(msg.clone());
                            Err(msg)
                        }
                    }
                };

                let push_record = |rec: InputJournalRecord,
                                   raw_batch: &mut Vec<u8>,
                                   batch_records: &mut usize,
                                   last_err: &mut Option<String>| {
                    match rec.encode_framed() {
                        Ok(framed) => {
                            raw_batch.extend_from_slice(&framed);
                            *batch_records = batch_records.saturating_add(1);
                        }
                        Err(e) => {
                            counters_thread.record_error(e.clone());
                            *last_err = Some(e);
                        }
                    }
                };

                loop {
                    match rx.recv_timeout(flush_interval) {
                        Ok(JournalWriterCmd::Record(rec)) => {
                            push_record(rec, &mut raw_batch, &mut batch_records, &mut last_err);
                            while batch_records < flush_records {
                                match rx.try_recv() {
                                    Ok(JournalWriterCmd::Record(rec2)) => {
                                        push_record(
                                            rec2,
                                            &mut raw_batch,
                                            &mut batch_records,
                                            &mut last_err,
                                        );
                                    }
                                    Ok(JournalWriterCmd::Flush(ack)) => {
                                        let res = flush_batch(
                                            &mut file,
                                            &mut raw_batch,
                                            &mut batch_records,
                                            &mut last_err,
                                        );
                                        let _ = ack.try_send(res);
                                    }
                                    Ok(JournalWriterCmd::Close(ack)) => {
                                        let res = flush_batch(
                                            &mut file,
                                            &mut raw_batch,
                                            &mut batch_records,
                                            &mut last_err,
                                        );
                                        let _ = ack.try_send(res);
                                        return;
                                    }
                                    Err(mpsc::TryRecvError::Empty) => break,
                                    Err(mpsc::TryRecvError::Disconnected) => {
                                        let _ = flush_batch(
                                            &mut file,
                                            &mut raw_batch,
                                            &mut batch_records,
                                            &mut last_err,
                                        );
                                        return;
                                    }
                                }
                            }
                            if batch_records >= flush_records {
                                let _ = flush_batch(
                                    &mut file,
                                    &mut raw_batch,
                                    &mut batch_records,
                                    &mut last_err,
                                );
                            }
                        }
                        Ok(JournalWriterCmd::Flush(ack)) => {
                            let res = flush_batch(
                                &mut file,
                                &mut raw_batch,
                                &mut batch_records,
                                &mut last_err,
                            );
                            let _ = ack.try_send(res);
                        }
                        Ok(JournalWriterCmd::Close(ack)) => {
                            let res = flush_batch(
                                &mut file,
                                &mut raw_batch,
                                &mut batch_records,
                                &mut last_err,
                            );
                            let _ = ack.try_send(res);
                            return;
                        }
                        Err(mpsc::RecvTimeoutError::Timeout) => {
                            if !raw_batch.is_empty() {
                                let _ = flush_batch(
                                    &mut file,
                                    &mut raw_batch,
                                    &mut batch_records,
                                    &mut last_err,
                                );
                            }
                        }
                        Err(mpsc::RecvTimeoutError::Disconnected) => {
                            let _ = flush_batch(
                                &mut file,
                                &mut raw_batch,
                                &mut batch_records,
                                &mut last_err,
                            );
                            return;
                        }
                    }
                }
            })
            .map_err(|e| format!("spawn mev-input-journal-io thread failed: {e}"))?;

        Ok(Self {
            path: path_buf,
            origin_instant: Instant::now(),
            tx: Mutex::new(Some(tx)),
            worker: Mutex::new(Some(handle)),
            closed: AtomicBool::new(false),
            counters,
        })
    }

    /// Opens `path` using [`InputJournalWriterConfig::default()`].
    pub fn open_default(path: impl AsRef<Path>, header: InputJournalHeader) -> Result<Self, String> {
        Self::open(path, header, InputJournalWriterConfig::default())
    }

    /// Returns the filesystem path of the underlying `input-journal.zst` file.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Monotonic nanoseconds elapsed since this writer was opened (fast `Instant::now()` delta).
    #[inline]
    pub fn now_mono_ns(&self) -> u64 {
        u64::try_from(self.origin_instant.elapsed().as_nanos()).unwrap_or(u64::MAX)
    }

    /// Non-blocking enqueue of a pre-constructed [`InputJournalRecord`].
    ///
    /// Returns `true` if queued, or `false` if dropped due to channel overflow or closed state.
    /// NEVER blocks the calling network/ingress task.
    pub fn try_record(&self, record: InputJournalRecord) -> bool {
        if self.closed.load(Ordering::Acquire) {
            self.counters
                .records_dropped_closed
                .fetch_add(1, Ordering::Relaxed);
            return false;
        }
        let guard = self.tx.lock().unwrap_or_else(|e| e.into_inner());
        let Some(ref tx) = *guard else {
            self.counters
                .records_dropped_closed
                .fetch_add(1, Ordering::Relaxed);
            return false;
        };
        match tx.try_send(JournalWriterCmd::Record(record)) {
            Ok(()) => {
                self.counters
                    .records_enqueued
                    .fetch_add(1, Ordering::Relaxed);
                true
            }
            Err(mpsc::TrySendError::Full(_)) => {
                self.counters
                    .records_dropped_overflow
                    .fetch_add(1, Ordering::Relaxed);
                false
            }
            Err(mpsc::TrySendError::Disconnected(_)) => {
                self.counters
                    .records_dropped_closed
                    .fetch_add(1, Ordering::Relaxed);
                false
            }
        }
    }

    /// Convenience non-blocking record helper that stamps `mono_ns = self.now_mono_ns()`.
    #[inline]
    pub fn record_now(
        &self,
        wall_ms: u64,
        source: InputJournalSource,
        kind: InputJournalRecordKind,
        payload: Vec<u8>,
    ) -> bool {
        self.try_record(InputJournalRecord {
            mono_ns: self.now_mono_ns(),
            wall_ms,
            source,
            kind,
            payload,
        })
    }

    /// Convenience non-blocking helper for recording canonical `HeadArrival` metadata.
    #[inline]
    pub fn record_head_arrival(
        &self,
        wall_ms: u64,
        block_number: u64,
        block_hash: B256,
        parent_hash: B256,
        timestamp: u64,
    ) -> bool {
        self.record_now(
            wall_ms,
            InputJournalSource::BlockHeadArrival,
            InputJournalRecordKind::HeadArrival {
                block_number,
                block_hash,
                parent_hash,
                timestamp,
            },
            Vec::new(),
        )
    }

    /// Returns a snapshot of enqueued / written / dropped / IO-error counters.
    pub fn stats(&self) -> InputJournalWriterStats {
        self.counters.snapshot()
    }

    /// Returns the number of records dropped due to bounded-channel overflow.
    pub fn dropped_overflow_count(&self) -> u64 {
        self.counters
            .records_dropped_overflow
            .load(Ordering::Relaxed)
    }

    /// Returns any captured background IO error messages.
    pub fn io_error_messages(&self) -> Vec<String> {
        self.counters
            .error_messages
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Flushes all currently queued records into a completed zstd frame on disk.
    pub fn flush(&self) -> Result<(), String> {
        let tx = {
            let guard = self.tx.lock().unwrap_or_else(|e| e.into_inner());
            guard.clone()
        };
        let Some(tx) = tx else {
            return Ok(());
        };
        let (ack_tx, ack_rx) = mpsc::sync_channel::<Result<(), String>>(1);
        tx.send(JournalWriterCmd::Flush(ack_tx))
            .map_err(|_| "InputJournal writer disconnected during flush".to_string())?;
        ack_rx
            .recv()
            .map_err(|_| "InputJournal flush ack channel closed".to_string())?
    }

    /// Drains all queued records in strict FIFO order, finishes the zstd frame, flushes to disk,
    /// and joins the background IO thread. Idempotent across repeated calls and `Drop`.
    pub fn flush_and_close(&self) -> Result<(), String> {
        self.closed.store(true, Ordering::Release);
        let tx_opt = self.tx.lock().unwrap_or_else(|e| e.into_inner()).take();
        let worker_opt = self.worker.lock().unwrap_or_else(|e| e.into_inner()).take();

        let mut close_res: Result<(), String> = Ok(());
        if let Some(tx) = tx_opt {
            let (ack_tx, ack_rx) = mpsc::sync_channel::<Result<(), String>>(1);
            let send_res = tx.send(JournalWriterCmd::Close(ack_tx));
            drop(tx);
            match send_res {
                Ok(()) => match ack_rx.recv() {
                    Ok(res) => close_res = res,
                    Err(_) => {
                        close_res = Err("InputJournal close ack channel closed".to_string());
                    }
                },
                Err(_) => {
                    close_res = Err("InputJournal writer thread exited before close".to_string());
                }
            }
        }
        if let Some(handle) = worker_opt {
            if handle.join().is_err() && close_res.is_ok() {
                close_res = Err("InputJournal writer thread panicked".to_string());
            }
        }
        close_res
    }
}

impl Drop for AsyncInputJournalWriter {
    fn drop(&mut self) {
        let _ = self.flush_and_close();
    }
}

/// Outcome of reading a single exact byte slice from the streaming zstd decoder.
enum ReadExactStatus {
    Ok,
    CleanEof,
    TruncatedTail,
}

/// Streaming reader for `input-journal.zst` yielding the header and sequential [`InputJournalRecord`]s.
///
/// Handles graceful tail truncation on crashed/unclosed live runs: any partial trailing zstd frame
/// or partial trailing record prefix/body stops iteration cleanly and sets [`Self::saw_truncated_tail`].
/// Hard format corruption (invalid magic, unsupported version, or CRC-32 mismatch on a complete
/// record) fails closed with `Err(...)`.
pub struct InputJournalReader<R: Read = BufReader<File>> {
    decoder: zstd::stream::read::Decoder<'static, BufReader<R>>,
    header: InputJournalHeader,
    records_read: u64,
    finished: bool,
    truncated_tail: bool,
}

impl InputJournalReader<File> {
    /// Opens an `input-journal.zst` file on disk and decodes/validates its header.
    pub fn open(path: impl AsRef<Path>) -> Result<Self, String> {
        let file = File::open(path.as_ref()).map_err(|e| {
            format!(
                "open InputJournal '{}' failed: {e}",
                path.as_ref().display()
            )
        })?;
        Self::from_reader(file)
    }

    /// Lightweight metadata peek: reads the header, first record timestamp, and first
    /// `HeadArrival` without loading the remainder of the journal into memory.
    pub fn peek_metadata(path: impl AsRef<Path>) -> Result<InputJournalMetadataPeek, String> {
        let mut reader = Self::open(path)?;
        let header = reader.header().clone();
        let mut first_record_wall_ms: Option<u64> = None;
        let mut first_record_mono_ns: Option<u64> = None;
        let mut first_block: Option<InputJournalFirstBlock> = None;

        while let Some(rec) = reader.next_record()? {
            if first_record_wall_ms.is_none() {
                first_record_wall_ms = Some(rec.wall_ms);
                first_record_mono_ns = Some(rec.mono_ns);
            }
            if let InputJournalRecordKind::HeadArrival {
                block_number,
                block_hash,
                parent_hash,
                timestamp,
            } = rec.kind
            {
                first_block = Some(InputJournalFirstBlock {
                    block_number,
                    block_hash,
                    parent_hash,
                    timestamp,
                    arrival_mono_ns: rec.mono_ns,
                    arrival_wall_ms: rec.wall_ms,
                });
                break;
            }
        }

        let start_wall_ms = first_record_wall_ms.unwrap_or(header.anchor_wall_ms);
        Ok(InputJournalMetadataPeek {
            header,
            first_record_wall_ms,
            first_record_mono_ns,
            first_block,
            start_wall_ms,
            truncated_tail: reader.saw_truncated_tail(),
        })
    }
}

impl<R: Read> InputJournalReader<R> {
    /// Creates a streaming reader from any [`std::io::Read`] source and validates the header.
    pub fn from_reader(reader: R) -> Result<Self, String> {
        let mut decoder = zstd::stream::read::Decoder::new(reader)
            .map_err(|e| format!("initialize zstd InputJournal decoder failed: {e}"))?;

        let mut prefix = [0u8; 20];
        decoder
            .read_exact(&mut prefix)
            .map_err(|e| format!("read InputJournal header prefix failed: {e}"))?;

        if prefix[0..8] != INPUT_JOURNAL_MAGIC {
            return Err(format!(
                "invalid InputJournal magic {:?} (expected {:?})",
                &prefix[0..8],
                INPUT_JOURNAL_MAGIC
            ));
        }
        let version = u16::from_le_bytes([prefix[8], prefix[9]]);
        if version != INPUT_JOURNAL_FORMAT_VERSION {
            return Err(format!(
                "unsupported InputJournal format version {version} (expected {INPUT_JOURNAL_FORMAT_VERSION})"
            ));
        }
        let _flags = u16::from_le_bytes([prefix[10], prefix[11]]);
        let header_len = u32::from_le_bytes([prefix[12], prefix[13], prefix[14], prefix[15]]) as usize;
        let expected_crc = u32::from_le_bytes([prefix[16], prefix[17], prefix[18], prefix[19]]);
        if header_len == 0 || header_len > MAX_INPUT_JOURNAL_HEADER_BYTES {
            return Err(format!(
                "invalid InputJournal header length {header_len} (max {MAX_INPUT_JOURNAL_HEADER_BYTES})"
            ));
        }

        let mut header_json = vec![0u8; header_len];
        decoder
            .read_exact(&mut header_json)
            .map_err(|e| format!("read InputJournal header JSON failed: {e}"))?;
        let actual_crc = crc32_ieee(&header_json);
        if actual_crc != expected_crc {
            return Err(format!(
                "InputJournal header CRC-32 mismatch: expected {expected_crc:#010x}, actual {actual_crc:#010x}"
            ));
        }
        let header: InputJournalHeader = serde_json::from_slice(&header_json)
            .map_err(|e| format!("parse InputJournalHeader JSON failed: {e}"))?;

        Ok(Self {
            decoder,
            header,
            records_read: 0,
            finished: false,
            truncated_tail: false,
        })
    }

    /// Returns the validated [`InputJournalHeader`].
    pub fn header(&self) -> &InputJournalHeader {
        &self.header
    }

    /// Returns how many complete records have been yielded so far.
    pub fn records_read(&self) -> u64 {
        self.records_read
    }

    /// Returns `true` if iteration terminated due to a truncated/unclosed zstd tail or partial
    /// trailing record (e.g. crashed live process) rather than a clean EOF.
    pub fn saw_truncated_tail(&self) -> bool {
        self.truncated_tail
    }

    /// Reads the next complete [`InputJournalRecord`], or `Ok(None)` at EOF / graceful truncated tail.
    ///
    /// Fails closed with `Err(...)` if a complete record fails CRC-32 verification or has invalid framing.
    pub fn next_record(&mut self) -> Result<Option<InputJournalRecord>, String> {
        if self.finished {
            return Ok(None);
        }

        let mut hdr = [0u8; 8];
        match read_exact_graceful(&mut self.decoder, &mut hdr)? {
            ReadExactStatus::CleanEof => {
                self.finished = true;
                return Ok(None);
            }
            ReadExactStatus::TruncatedTail => {
                self.finished = true;
                self.truncated_tail = true;
                return Ok(None);
            }
            ReadExactStatus::Ok => {}
        }

        let body_len = u32::from_le_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]) as usize;
        let expected_crc = u32::from_le_bytes([hdr[4], hdr[5], hdr[6], hdr[7]]);
        if body_len == 0 || body_len > MAX_INPUT_JOURNAL_RECORD_BYTES {
            self.finished = true;
            return Err(format!(
                "corrupt InputJournal record length {body_len} at record index {}",
                self.records_read
            ));
        }

        let mut body = vec![0u8; body_len];
        match read_exact_graceful(&mut self.decoder, &mut body)? {
            ReadExactStatus::Ok => {}
            ReadExactStatus::CleanEof | ReadExactStatus::TruncatedTail => {
                self.finished = true;
                self.truncated_tail = true;
                return Ok(None);
            }
        }

        let actual_crc = crc32_ieee(&body);
        if actual_crc != expected_crc {
            self.finished = true;
            return Err(format!(
                "InputJournal record {} CRC-32 mismatch: expected {expected_crc:#010x}, actual {actual_crc:#010x}",
                self.records_read
            ));
        }

        let record = InputJournalRecord::decode_body(&body)?;
        self.records_read = self.records_read.saturating_add(1);
        Ok(Some(record))
    }
}

impl<R: Read> Iterator for InputJournalReader<R> {
    type Item = Result<InputJournalRecord, String>;

    fn next(&mut self) -> Option<Self::Item> {
        match self.next_record() {
            Ok(Some(rec)) => Some(Ok(rec)),
            Ok(None) => None,
            Err(e) => Some(Err(e)),
        }
    }
}

fn is_zstd_truncation_io_error(err: &io::Error) -> bool {
    if err.kind() == io::ErrorKind::UnexpectedEof {
        return true;
    }
    let msg = err.to_string().to_ascii_lowercase();
    msg.contains("incomplete")
        || msg.contains("truncated")
        || msg.contains("unexpected eof")
        || msg.contains("src size is incorrect")
        || msg.contains("premature eof")
}

fn read_exact_graceful<R: Read>(reader: &mut R, buf: &mut [u8]) -> Result<ReadExactStatus, String> {
    let mut filled = 0usize;
    while filled < buf.len() {
        match reader.read(&mut buf[filled..]) {
            Ok(0) => {
                return Ok(if filled == 0 {
                    ReadExactStatus::CleanEof
                } else {
                    ReadExactStatus::TruncatedTail
                });
            }
            Ok(n) => {
                filled += n;
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) if is_zstd_truncation_io_error(&e) => {
                return Ok(ReadExactStatus::TruncatedTail);
            }
            Err(e) => {
                return Err(format!("read zstd InputJournal stream failed: {e}"));
            }
        }
    }
    Ok(ReadExactStatus::Ok)
}

fn read_u8(buf: &[u8], cursor: &mut usize, field: &str) -> Result<u8, String> {
    if *cursor + 1 > buf.len() {
        return Err(format!("truncated InputJournal record reading {field}"));
    }
    let v = buf[*cursor];
    *cursor += 1;
    Ok(v)
}

fn read_u16_le(buf: &[u8], cursor: &mut usize, field: &str) -> Result<u16, String> {
    let slice = read_slice(buf, cursor, 2, field)?;
    Ok(u16::from_le_bytes([slice[0], slice[1]]))
}

fn read_u32_le(buf: &[u8], cursor: &mut usize, field: &str) -> Result<u32, String> {
    let slice = read_slice(buf, cursor, 4, field)?;
    Ok(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn read_u64_le(buf: &[u8], cursor: &mut usize, field: &str) -> Result<u64, String> {
    let slice = read_slice(buf, cursor, 8, field)?;
    Ok(u64::from_le_bytes([
        slice[0], slice[1], slice[2], slice[3], slice[4], slice[5], slice[6], slice[7],
    ]))
}

fn read_slice<'a>(
    buf: &'a [u8],
    cursor: &mut usize,
    len: usize,
    field: &str,
) -> Result<&'a [u8], String> {
    let end = cursor
        .checked_add(len)
        .ok_or_else(|| format!("InputJournal offset overflow reading {field}"))?;
    if end > buf.len() {
        return Err(format!(
            "truncated InputJournal record reading {field}: need {len} bytes, only {} left",
            buf.len().saturating_sub(*cursor)
        ));
    }
    let out = &buf[*cursor..end];
    *cursor = end;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_primitives::Address;
    use std::collections::BTreeMap;
    use std::sync::atomic::AtomicU64;

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

    fn temp_journal_path(tag: &str) -> PathBuf {
        let n = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        std::env::temp_dir().join(format!("mev-input-journal-test-{pid}-{n}-{tag}.zst"))
    }

    fn sample_endpoints() -> Vec<StateStreamEndpointConfig> {
        vec![
            StateStreamEndpointConfig {
                stream_name: "titan-eu".to_string(),
                ws_url: "wss://user:supersecret@eu.data.titanbuilder.xyz:8443/v1/stream?api_key=SECRET123#frag".to_string(),
                ws_headers: BTreeMap::from([
                    ("Authorization".to_string(), "Bearer TOP_SECRET_TOKEN".to_string()),
                    ("X-Api-Key".to_string(), "ANOTHER_SECRET".to_string()),
                ]),
                fee_recipient_spec: FeeRecipientSpec::Address(Address::repeat_byte(0x42)),
                venue_ttl_ms: 1_500,
                strict_wire_protocol: true,
            },
            StateStreamEndpointConfig {
                stream_name: "bombora".to_string(),
                ws_url: "wss://stream.bombora.xyz:443/ws?token=BOMBORA_SECRET".to_string(),
                ws_headers: BTreeMap::new(),
                fee_recipient_spec: FeeRecipientSpec::DefaultCoinbase,
                venue_ttl_ms: 2_000,
                strict_wire_protocol: false,
            },
        ]
    }

    fn sample_header() -> InputJournalHeader {
        InputJournalHeader::new(
            "run-cut1-test-001",
            1,
            "a145f0ef",
            "sha256:bin-release-deadbeef",
            "sha256:cfg-112233",
            "sha256:ready-445566",
            1_767_000_000_123,
            &sample_endpoints(),
            vec!["0x1111111111111111111111111111111111111111".to_string()],
        )
    }

    #[test]
    fn input_journal_header_scrubs_all_secrets_and_roundtrips() {
        let header = sample_header();
        assert_eq!(header.state_stream_endpoints.len(), 2);

        let ep0 = &header.state_stream_endpoints[0];
        assert_eq!(ep0.stream_name, "titan-eu");
        assert_eq!(ep0.scrubbed_ws_url, "wss://eu.data.titanbuilder.xyz:8443");
        assert_eq!(
            ep0.fee_recipient_spec,
            FeeRecipientSpec::Address(Address::repeat_byte(0x42))
        );
        assert_eq!(ep0.venue_ttl_ms, 1_500);
        assert!(ep0.strict_wire_protocol);

        let ep1 = &header.state_stream_endpoints[1];
        assert_eq!(ep1.stream_name, "bombora");
        assert_eq!(ep1.scrubbed_ws_url, "wss://stream.bombora.xyz");
        assert_eq!(ep1.fee_recipient_spec, FeeRecipientSpec::DefaultCoinbase);
        assert_eq!(ep1.venue_ttl_ms, 2_000);
        assert!(!ep1.strict_wire_protocol);

        let json = serde_json::to_string(&header).expect("serialize header");
        for secret in ["supersecret", "SECRET123", "TOP_SECRET_TOKEN", "ANOTHER_SECRET", "BOMBORA_SECRET"] {
            assert!(
                !json.contains(secret),
                "scrubbed header JSON must NOT contain secret {secret:?}"
            );
        }

        // Roundtrip to replay-safe StateStreamEndpointConfig preserves decoder config with empty headers.
        let replay_ep0 = ep0.to_replay_endpoint_config();
        assert_eq!(replay_ep0.stream_name, "titan-eu");
        assert_eq!(replay_ep0.ws_url, "wss://eu.data.titanbuilder.xyz:8443");
        assert!(replay_ep0.ws_headers.is_empty());
        assert_eq!(replay_ep0.fee_recipient_spec, ep0.fee_recipient_spec);
        assert_eq!(replay_ep0.venue_ttl_ms, 1_500);
        assert!(replay_ep0.strict_wire_protocol);
    }

    #[test]
    fn input_journal_full_roundtrip_all_sources_and_kinds() {
        let path = temp_journal_path("roundtrip");
        let header = sample_header();

        let records = vec![
            InputJournalRecord {
                mono_ns: 1_000,
                wall_ms: 1_767_000_000_200,
                source: InputJournalSource::StateStream("titan-eu".into()),
                kind: InputJournalRecordKind::Connect,
                payload: b"connected".to_vec(),
            },
            InputJournalRecord {
                mono_ns: 2_500,
                wall_ms: 1_767_000_000_205,
                source: InputJournalSource::StateStream("titan-eu".into()),
                kind: InputJournalRecordKind::WsText,
                payload: br#"{"seq":1,"venues":{}}"#.to_vec(),
            },
            InputJournalRecord {
                mono_ns: 3_000,
                wall_ms: 1_767_000_000_206,
                source: InputJournalSource::StateStream("bombora".into()),
                kind: InputJournalRecordKind::WsBinary,
                payload: vec![0x01, 0x02, 0xff, 0x00],
            },
            InputJournalRecord {
                mono_ns: 4_000,
                wall_ms: 1_767_000_000_210,
                source: InputJournalSource::PublicMempool,
                kind: InputJournalRecordKind::RpcTxByHashJson,
                payload: br#"{"jsonrpc":"2.0","id":1,"result":{"hash":"0xabc"}}"#.to_vec(),
            },
            InputJournalRecord {
                mono_ns: 5_000,
                wall_ms: 1_767_000_000_220,
                source: InputJournalSource::MevShare,
                kind: InputJournalRecordKind::SseChunk,
                payload: b"data: {\"hash\":\"0x123\"}\n\n".to_vec(),
            },
            InputJournalRecord {
                mono_ns: 6_000,
                wall_ms: 1_767_000_000_230,
                source: InputJournalSource::MevBlocker,
                kind: InputJournalRecordKind::WsText,
                payload: br#"{"method":"eth_subscription","params":{"result":{}}}"#.to_vec(),
            },
            InputJournalRecord {
                mono_ns: 7_000,
                wall_ms: 1_767_000_000_240,
                source: InputJournalSource::Servo,
                kind: InputJournalRecordKind::WsText,
                payload: br#"{"orderId":"ord-1"}"#.to_vec(),
            },
            InputJournalRecord {
                mono_ns: 8_000,
                wall_ms: 1_767_000_000_250,
                source: InputJournalSource::Claim,
                kind: InputJournalRecordKind::WsText,
                payload: br#"{"logIndex":"0x0"}"#.to_vec(),
            },
            InputJournalRecord {
                mono_ns: 9_000,
                wall_ms: 1_767_000_000_260,
                source: InputJournalSource::BlockFeedNewHeads,
                kind: InputJournalRecordKind::WsText,
                payload: br#"{"number":"0x19789dc"}"#.to_vec(),
            },
            InputJournalRecord {
                mono_ns: 9_500,
                wall_ms: 1_767_000_000_261,
                source: InputJournalSource::BlockFeedBeaconSse,
                kind: InputJournalRecordKind::SseChunk,
                payload: b"event: head\ndata: {\"slot\":\"123\"}\n\n".to_vec(),
            },
            InputJournalRecord {
                mono_ns: 10_000,
                wall_ms: 1_767_000_000_262,
                source: InputJournalSource::BlockHeadArrival,
                kind: InputJournalRecordKind::HeadArrival {
                    block_number: 26_708_444,
                    block_hash: B256::repeat_byte(0xaa),
                    parent_hash: B256::repeat_byte(0x99),
                    timestamp: 1_767_000_000,
                },
                payload: Vec::new(),
            },
            InputJournalRecord {
                mono_ns: 11_000,
                wall_ms: 1_767_000_000_300,
                source: InputJournalSource::StateStream("titan-eu".into()),
                kind: InputJournalRecordKind::Disconnect,
                payload: b"eof".to_vec(),
            },
        ];

        {
            let writer = AsyncInputJournalWriter::open(
                &path,
                header.clone(),
                InputJournalWriterConfig {
                    channel_capacity: 64,
                    zstd_level: 1,
                    frame_flush_records: 4, // force multiple zstd frames
                    frame_flush_interval: Duration::from_millis(50),
                },
            )
            .expect("open writer");
            for rec in &records {
                assert!(writer.try_record(rec.clone()));
            }
            writer.flush_and_close().expect("flush_and_close");
            let stats = writer.stats();
            assert_eq!(stats.records_enqueued, records.len() as u64);
            assert_eq!(stats.records_written, records.len() as u64);
            assert_eq!(stats.records_dropped_overflow, 0);
            assert_eq!(stats.io_errors, 0);
            assert!(stats.frames_flushed >= 4); // header + 3 record batches
        }

        // Metadata peek must find header, first record wall_ms, and first HeadArrival.
        let peek = InputJournalReader::peek_metadata(&path).expect("peek_metadata");
        assert_eq!(peek.header, header);
        assert_eq!(peek.first_record_wall_ms, Some(1_767_000_000_200));
        assert_eq!(peek.first_record_mono_ns, Some(1_000));
        assert_eq!(peek.start_wall_ms, 1_767_000_000_200);
        assert!(!peek.truncated_tail);
        assert_eq!(
            peek.first_block,
            Some(InputJournalFirstBlock {
                block_number: 26_708_444,
                block_hash: B256::repeat_byte(0xaa),
                parent_hash: B256::repeat_byte(0x99),
                timestamp: 1_767_000_000,
                arrival_mono_ns: 10_000,
                arrival_wall_ms: 1_767_000_000_262,
            })
        );

        // Full streaming read matches every record byte-for-byte.
        let mut reader = InputJournalReader::open(&path).expect("open reader");
        assert_eq!(reader.header(), &header);
        let mut got = Vec::new();
        while let Some(rec) = reader.next_record().expect("next_record") {
            got.push(rec);
        }
        assert!(!reader.saw_truncated_tail());
        assert_eq!(reader.records_read(), records.len() as u64);
        assert_eq!(got, records);

        let _ = fs::remove_file(&path);
    }

    #[test]
    fn input_journal_truncated_zstd_tail_and_truncated_record_recover_gracefully() {
        let path = temp_journal_path("truncated-tail");
        let header = sample_header();

        let rec1 = InputJournalRecord {
            mono_ns: 100,
            wall_ms: 1_767_000_100_000,
            source: InputJournalSource::PublicMempool,
            kind: InputJournalRecordKind::WsText,
            payload: br#"{"tx":"first"}"#.to_vec(),
        };
        let rec2 = InputJournalRecord {
            mono_ns: 200,
            wall_ms: 1_767_000_100_050,
            source: InputJournalSource::MevShare,
            kind: InputJournalRecordKind::SseChunk,
            payload: b"data: second\n\n".to_vec(),
        };
        let rec3 = InputJournalRecord {
            mono_ns: 300,
            wall_ms: 1_767_000_100_100,
            source: InputJournalSource::Servo,
            kind: InputJournalRecordKind::WsText,
            payload: vec![b'x'; 4096],
        };

        // Write header + rec1 + rec2 in committed zstd frames, then append a half-written zstd frame for rec3.
        let mut bytes = Vec::new();
        {
            let mut enc = zstd::stream::write::Encoder::new(&mut bytes, 1).unwrap();
            enc.write_all(&encode_header_bytes(&header).unwrap()).unwrap();
            enc.finish().unwrap();
        }
        {
            let mut enc = zstd::stream::write::Encoder::new(&mut bytes, 1).unwrap();
            enc.write_all(&rec1.encode_framed().unwrap()).unwrap();
            enc.write_all(&rec2.encode_framed().unwrap()).unwrap();
            enc.finish().unwrap();
        }
        let mut third_frame = Vec::new();
        {
            let mut enc = zstd::stream::write::Encoder::new(&mut third_frame, 1).unwrap();
            enc.write_all(&rec3.encode_framed().unwrap()).unwrap();
            enc.finish().unwrap();
        }
        // Append only the first half of the third zstd frame (simulating crash mid-frame write).
        bytes.extend_from_slice(&third_frame[..third_frame.len() / 2]);
        fs::write(&path, &bytes).expect("write truncated journal");

        let mut reader = InputJournalReader::open(&path).expect("open truncated journal");
        let mut got = Vec::new();
        while let Some(rec) = reader.next_record().expect("graceful tail read") {
            got.push(rec);
        }
        assert_eq!(got, vec![rec1.clone(), rec2.clone()]);
        assert!(reader.saw_truncated_tail());

        // Also test a valid zstd frame whose inner decompressed stream ends mid-record.
        let mut partial_record_bytes = Vec::new();
        {
            let mut enc = zstd::stream::write::Encoder::new(&mut partial_record_bytes, 1).unwrap();
            enc.write_all(&encode_header_bytes(&header).unwrap()).unwrap();
            enc.write_all(&rec1.encode_framed().unwrap()).unwrap();
            let rec2_framed = rec2.encode_framed().unwrap();
            enc.write_all(&rec2_framed[..rec2_framed.len() - 5]).unwrap();
            enc.finish().unwrap();
        }
        let mut reader2 =
            InputJournalReader::from_reader(partial_record_bytes.as_slice()).expect("open partial");
        assert_eq!(reader2.next_record().expect("rec1"), Some(rec1));
        assert_eq!(reader2.next_record().expect("truncated rec2 -> None"), None);
        assert!(reader2.saw_truncated_tail());

        let _ = fs::remove_file(&path);
    }

    #[test]
    fn input_journal_detects_crc_corruption_fail_closed() {
        let header = sample_header();
        let rec = InputJournalRecord {
            mono_ns: 42,
            wall_ms: 1_767_000_200_000,
            source: InputJournalSource::Claim,
            kind: InputJournalRecordKind::WsText,
            payload: b"hello world".to_vec(),
        };
        let mut framed = rec.encode_framed().unwrap();
        // Flip a byte inside the payload (complete record, bad CRC-32).
        let last = framed.len() - 1;
        framed[last] ^= 0x55;

        let mut zst_bytes = Vec::new();
        {
            let mut enc = zstd::stream::write::Encoder::new(&mut zst_bytes, 1).unwrap();
            enc.write_all(&encode_header_bytes(&header).unwrap()).unwrap();
            enc.write_all(&framed).unwrap();
            enc.finish().unwrap();
        }

        let mut reader = InputJournalReader::from_reader(zst_bytes.as_slice()).expect("open");
        let err = reader
            .next_record()
            .expect_err("corrupted CRC-32 must fail closed");
        assert!(err.contains("CRC-32 mismatch"), "unexpected error: {err}");
    }

    #[test]
    fn input_journal_async_flush_and_drop_persistence() {
        let path = temp_journal_path("async-flush");
        let header = sample_header();
        let writer = AsyncInputJournalWriter::open(
            &path,
            header.clone(),
            InputJournalWriterConfig {
                channel_capacity: 128,
                zstd_level: 1,
                frame_flush_records: 1000,
                frame_flush_interval: Duration::from_secs(60),
            },
        )
        .expect("open writer");

        assert!(writer.record_head_arrival(
            1_767_000_500_000,
            26_800_001,
            B256::repeat_byte(0x11),
            B256::repeat_byte(0x10),
            1_767_000_500,
        ));
        assert!(writer.record_now(
            1_767_000_500_010,
            InputJournalSource::StateStream("bombora".into()),
            InputJournalRecordKind::WsText,
            b"{}".to_vec(),
        ));

        // Explicit flush commits an independent zstd frame readable immediately while writer stays open.
        writer.flush().expect("explicit flush");
        let peek = InputJournalReader::peek_metadata(&path).expect("peek after flush");
        assert_eq!(peek.start_wall_ms, 1_767_000_500_000);
        assert_eq!(
            peek.first_block.as_ref().map(|b| b.block_number),
            Some(26_800_001)
        );

        // Enqueue one more record and let Drop flush & close cleanly.
        assert!(writer.record_now(
            1_767_000_500_020,
            InputJournalSource::PublicMempool,
            InputJournalRecordKind::WsText,
            b"{\"hash\":\"0x1\"}".to_vec(),
        ));
        drop(writer);

        let reader = InputJournalReader::open(&path).expect("open after drop");
        let recs: Vec<InputJournalRecord> = reader.collect::<Result<Vec<_>, _>>().expect("read all");
        assert_eq!(recs.len(), 3);
        assert_eq!(recs[0].wall_ms, 1_767_000_500_000);
        assert_eq!(recs[1].wall_ms, 1_767_000_500_010);
        assert_eq!(recs[2].wall_ms, 1_767_000_500_020);
        // Mono timestamps must be non-decreasing.
        assert!(recs[0].mono_ns <= recs[1].mono_ns && recs[1].mono_ns <= recs[2].mono_ns);

        let _ = fs::remove_file(&path);
    }
}
