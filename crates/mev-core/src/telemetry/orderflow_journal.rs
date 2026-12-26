//! Byte-exact 48-byte binary `orderflow-journal/` reader/writer & `orderflow-journal-close-receipt.json`
//! generator matching `listener/src/searcher/orderflow/observed-orderflow-journal.ts` 1:1.
//!
//! Hard invariants:
//! - Exact 48-byte big-endian record layout (`ORDERFLOW_RECORD_VERSION = 1`, `ORDERFLOW_SEGMENT_BLOCKS = 64`).
//! - Rolling per-`headBlock` SHA-256 `block_window_integrity` (`kind = 7`) seals written atomically
//!   alongside `block_window_sealed` (`kind = 6`).
//! - Directory mode `0700`, segment and close-receipt file mode `0600`.
//! - Zero raw `SystemTime::now()` calls (timestamps passed explicitly from injected `RuntimeClock`).

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const ORDERFLOW_RECORD_VERSION: u8 = 1;
pub const ORDERFLOW_RECORD_BYTES: usize = 48;
pub const ORDERFLOW_SEGMENT_BLOCKS: u64 = 64;
pub const ORDERFLOW_CLOSE_RECEIPT_SCHEMA: &str = "orderflow-journal-close-receipt/v1";

pub const ORDERFLOW_HEAD_FLAG_MEV_BLOCKER_CONNECTED: u8 = 0x01;
pub const ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED: u8 = 0x02;
pub const ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_SPAN2: u8 = 0x04;
pub const ORDERFLOW_HEAD_FLAG_MEV_BLOCKER_SPAN2: u8 = 0x08;
pub const ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED: u8 = 0x10;
pub const ORDERFLOW_HEAD_FLAG_STATE_STREAM_TITAN_EU_CONNECTED: u8 = 0x20;
pub const ORDERFLOW_HEAD_FLAG_STATE_STREAM_OTHER_CONNECTED: u8 = 0x40;
pub const ORDERFLOW_HEAD_FLAG_SERVO_CONNECTED: u8 = 0x80;

pub const ORDERFLOW_HEAD_EXT_FLAG_SERVO_SPAN2: u8 = 0x01;
pub const ORDERFLOW_HEAD_EXT_FLAG_MEV_SHARE_CONNECTED: u8 = 0x02;
pub const ORDERFLOW_HEAD_EXT_FLAG_MEV_SHARE_SPAN2: u8 = 0x04;

const KIND_HEAD_OBSERVED: u8 = 1;
const KIND_TX_FILTERED_DROP: u8 = 2;
const KIND_TX_ADMITTED: u8 = 3;
const KIND_STATE_STREAM_ADDRESS_OBSERVED: u8 = 4;
const KIND_JOURNAL_GAP_MARKER: u8 = 5;
const KIND_BLOCK_WINDOW_SEALED: u8 = 6;
const KIND_BLOCK_WINDOW_INTEGRITY: u8 = 7;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum OrderflowTxSource {
    MevBlocker,
    PublicMempool,
    Servo,
    MevShare,
}

impl OrderflowTxSource {
    fn to_code(self) -> u8 {
        match self {
            Self::MevBlocker => 1,
            Self::PublicMempool => 2,
            Self::Servo => 3,
            Self::MevShare => 4,
        }
    }

    fn from_code(code: u8) -> Option<Self> {
        match code {
            1 => Some(Self::MevBlocker),
            2 => Some(Self::PublicMempool),
            3 => Some(Self::Servo),
            4 => Some(Self::MevShare),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::MevBlocker => "mev-blocker",
            Self::PublicMempool => "public-mempool",
            Self::Servo => "servo",
            Self::MevShare => "mev-share",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum OrderflowStateStreamName {
    Bombora,
    TitanEu,
    Other,
}

impl OrderflowStateStreamName {
    pub fn normalize(raw: &str) -> Self {
        let lower = raw.trim().to_ascii_lowercase();
        if lower == "bombora" || lower.contains("bombora") {
            Self::Bombora
        } else if lower == "titan-eu" || lower.contains("titan") {
            Self::TitanEu
        } else {
            Self::Other
        }
    }

    fn to_code(self) -> u8 {
        match self {
            Self::Bombora => 1,
            Self::TitanEu => 2,
            Self::Other => 3,
        }
    }

    fn from_code(code: u8) -> Option<Self> {
        match code {
            1 => Some(Self::Bombora),
            2 => Some(Self::TitanEu),
            3 => Some(Self::Other),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Bombora => "bombora",
            Self::TitanEu => "titan-eu",
            Self::Other => "other",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum OrderflowStateStreamAddressRole {
    #[serde(rename = "priced")]
    Priced,
    #[serde(rename = "stateDiff")]
    StateDiff,
    #[serde(rename = "withdrawn")]
    Withdrawn,
}

impl OrderflowStateStreamAddressRole {
    fn to_code(self) -> u8 {
        match self {
            Self::Priced => 1,
            Self::StateDiff => 2,
            Self::Withdrawn => 3,
        }
    }

    fn from_code(code: u8) -> Option<Self> {
        match code {
            1 => Some(Self::Priced),
            2 => Some(Self::StateDiff),
            3 => Some(Self::Withdrawn),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Priced => "priced",
            Self::StateDiff => "stateDiff",
            Self::Withdrawn => "withdrawn",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OrderflowDropReason {
    None,
    UnmatchedAddress,
    NoTarget,
    RawSerializeFailed,
    StaticGasFiltered,
    QueueDropped,
}

impl OrderflowDropReason {
    fn to_code(self) -> u8 {
        match self {
            Self::None => 0,
            Self::UnmatchedAddress => 1,
            Self::NoTarget => 2,
            Self::RawSerializeFailed => 3,
            Self::StaticGasFiltered => 4,
            Self::QueueDropped => 5,
        }
    }

    fn from_code(code: u8) -> Option<Self> {
        match code {
            0 => Some(Self::None),
            1 => Some(Self::UnmatchedAddress),
            2 => Some(Self::NoTarget),
            3 => Some(Self::RawSerializeFailed),
            4 => Some(Self::StaticGasFiltered),
            5 => Some(Self::QueueDropped),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OrderflowJournalGapReason {
    BufferOverflow,
    FlushError,
}

impl OrderflowJournalGapReason {
    fn to_code(self) -> u8 {
        match self {
            Self::BufferOverflow => 1,
            Self::FlushError => 2,
        }
    }

    fn from_code(code: u8) -> Option<Self> {
        match code {
            1 => Some(Self::BufferOverflow),
            2 => Some(Self::FlushError),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OrderflowBlockSealReason {
    HeadAdvanced,
    CleanShutdown,
}

impl OrderflowBlockSealReason {
    fn to_code(self) -> u8 {
        match self {
            Self::HeadAdvanced => 1,
            Self::CleanShutdown => 2,
        }
    }

    fn from_code(code: u8) -> Option<Self> {
        match code {
            1 => Some(Self::HeadAdvanced),
            2 => Some(Self::CleanShutdown),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderflowHeadFlags {
    pub mev_blocker_connected: bool,
    pub public_mempool_connected: bool,
    pub public_mempool_span2: bool,
    pub mev_blocker_span2: bool,
    pub state_stream_bombora_connected: bool,
    pub state_stream_titan_eu_connected: bool,
    pub state_stream_other_connected: bool,
    pub servo_connected: bool,
    pub servo_span2: bool,
    pub mev_share_connected: bool,
    pub mev_share_span2: bool,
}

impl OrderflowHeadFlags {
    pub fn encode_mask(&self) -> u8 {
        let mut mask = 0u8;
        if self.mev_blocker_connected {
            mask |= ORDERFLOW_HEAD_FLAG_MEV_BLOCKER_CONNECTED;
        }
        if self.public_mempool_connected {
            mask |= ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED;
        }
        if self.public_mempool_span2 {
            mask |= ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_SPAN2;
        }
        if self.mev_blocker_span2 {
            mask |= ORDERFLOW_HEAD_FLAG_MEV_BLOCKER_SPAN2;
        }
        if self.state_stream_bombora_connected {
            mask |= ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED;
        }
        if self.state_stream_titan_eu_connected {
            mask |= ORDERFLOW_HEAD_FLAG_STATE_STREAM_TITAN_EU_CONNECTED;
        }
        if self.state_stream_other_connected {
            mask |= ORDERFLOW_HEAD_FLAG_STATE_STREAM_OTHER_CONNECTED;
        }
        if self.servo_connected {
            mask |= ORDERFLOW_HEAD_FLAG_SERVO_CONNECTED;
        }
        mask
    }

    pub fn encode_ext_mask(&self) -> u8 {
        let mut ext = 0u8;
        if self.servo_span2 {
            ext |= ORDERFLOW_HEAD_EXT_FLAG_SERVO_SPAN2;
        }
        if self.mev_share_connected {
            ext |= ORDERFLOW_HEAD_EXT_FLAG_MEV_SHARE_CONNECTED;
        }
        if self.mev_share_span2 {
            ext |= ORDERFLOW_HEAD_EXT_FLAG_MEV_SHARE_SPAN2;
        }
        ext
    }

    pub fn decode(mask: u8, ext: u8) -> Self {
        Self {
            mev_blocker_connected: (mask & ORDERFLOW_HEAD_FLAG_MEV_BLOCKER_CONNECTED) != 0,
            public_mempool_connected: (mask & ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED) != 0,
            public_mempool_span2: (mask & ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_SPAN2) != 0,
            mev_blocker_span2: (mask & ORDERFLOW_HEAD_FLAG_MEV_BLOCKER_SPAN2) != 0,
            state_stream_bombora_connected: (mask
                & ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED)
                != 0,
            state_stream_titan_eu_connected: (mask
                & ORDERFLOW_HEAD_FLAG_STATE_STREAM_TITAN_EU_CONNECTED)
                != 0,
            state_stream_other_connected: (mask & ORDERFLOW_HEAD_FLAG_STATE_STREAM_OTHER_CONNECTED)
                != 0,
            servo_connected: (mask & ORDERFLOW_HEAD_FLAG_SERVO_CONNECTED) != 0,
            servo_span2: (ext & ORDERFLOW_HEAD_EXT_FLAG_SERVO_SPAN2) != 0,
            mev_share_connected: (ext & ORDERFLOW_HEAD_EXT_FLAG_MEV_SHARE_CONNECTED) != 0,
            mev_share_span2: (ext & ORDERFLOW_HEAD_EXT_FLAG_MEV_SHARE_SPAN2) != 0,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OrderflowJournalRecord {
    HeadObserved {
        head_block: u32,
        seen_at_ms: u64,
        hash: [u8; 32],
        flags: OrderflowHeadFlags,
    },
    TxFilteredDrop {
        source: OrderflowTxSource,
        drop_reason: OrderflowDropReason,
        head_block: u32,
        seen_at_ms: u64,
        hash: [u8; 32],
    },
    TxAdmitted {
        source: OrderflowTxSource,
        head_block: u32,
        seen_at_ms: u64,
        hash: [u8; 32],
    },
    StateStreamAddressObserved {
        stream: OrderflowStateStreamName,
        role: OrderflowStateStreamAddressRole,
        head_block: u32,
        target_block: u64,
        seen_at_ms: u64,
        address: [u8; 20],
    },
    JournalGapMarker {
        gap_reason: OrderflowJournalGapReason,
        head_block: u32,
        seen_at_ms: u64,
        dropped_count: u64,
    },
    BlockWindowSealed {
        seal_reason: OrderflowBlockSealReason,
        head_block: u32,
        seen_at_ms: u64,
        hash: [u8; 32],
    },
    BlockWindowIntegrity {
        seal_reason: OrderflowBlockSealReason,
        head_block: u32,
        run_id_hash64: [u8; 8],
        record_count: u32,
        content_digest28: [u8; 28],
    },
}

/// Deterministic 8-byte (16 lowercase hex chars) run identifier embedded in `kind=7` integrity seals.
pub fn compute_orderflow_run_id_hash64(run_id: &str) -> ([u8; 8], String) {
    let digest = Sha256::digest(run_id.as_bytes());
    let mut bytes = [0u8; 8];
    bytes.copy_from_slice(&digest[..8]);
    let hex_str = hex::encode(bytes);
    (bytes, hex_str)
}

pub fn orderflow_segment_base_block(head_block: u64) -> u64 {
    (head_block / ORDERFLOW_SEGMENT_BLOCKS) * ORDERFLOW_SEGMENT_BLOCKS
}

pub fn orderflow_segment_filename(seg_base: u64) -> String {
    format!("segment-{seg_base}.bin")
}

pub fn parse_hex_32(raw: &str) -> Result<[u8; 32], String> {
    let body = raw
        .trim()
        .strip_prefix("0x")
        .or_else(|| raw.trim().strip_prefix("0X"))
        .ok_or_else(|| format!("expected 0x-prefixed 32-byte hex, got '{raw}'"))?;
    if body.len() != 64 {
        return Err(format!("expected 64 hex chars, got {}", body.len()));
    }
    let decoded = hex::decode(body).map_err(|e| format!("invalid hex32 '{raw}': {e}"))?;
    let mut out = [0u8; 32];
    out.copy_from_slice(&decoded);
    Ok(out)
}

pub fn parse_hex_20(raw: &str) -> Result<[u8; 20], String> {
    let body = raw
        .trim()
        .strip_prefix("0x")
        .or_else(|| raw.trim().strip_prefix("0X"))
        .ok_or_else(|| format!("expected 0x-prefixed 20-byte address, got '{raw}'"))?;
    if body.len() != 40 {
        return Err(format!("expected 40 hex chars, got {}", body.len()));
    }
    let decoded = hex::decode(body).map_err(|e| format!("invalid address '{raw}': {e}"))?;
    let mut out = [0u8; 20];
    out.copy_from_slice(&decoded);
    Ok(out)
}

/// Encodes one record into the exact 48-byte big-endian binary layout read by TS `decodeOrderflowRecord`.
pub fn encode_orderflow_record(rec: &OrderflowJournalRecord) -> [u8; ORDERFLOW_RECORD_BYTES] {
    let mut buf = [0u8; ORDERFLOW_RECORD_BYTES];
    buf[0] = ORDERFLOW_RECORD_VERSION;
    match rec {
        OrderflowJournalRecord::HeadObserved {
            head_block,
            seen_at_ms,
            hash,
            flags,
        } => {
            buf[1] = KIND_HEAD_OBSERVED;
            buf[2] = flags.encode_mask();
            buf[3] = flags.encode_ext_mask();
            buf[4..8].copy_from_slice(&head_block.to_be_bytes());
            buf[8..16].copy_from_slice(&seen_at_ms.to_be_bytes());
            buf[16..48].copy_from_slice(hash);
        }
        OrderflowJournalRecord::TxFilteredDrop {
            source,
            drop_reason,
            head_block,
            seen_at_ms,
            hash,
        } => {
            buf[1] = KIND_TX_FILTERED_DROP;
            buf[2] = source.to_code();
            buf[3] = drop_reason.to_code();
            buf[4..8].copy_from_slice(&head_block.to_be_bytes());
            buf[8..16].copy_from_slice(&seen_at_ms.to_be_bytes());
            buf[16..48].copy_from_slice(hash);
        }
        OrderflowJournalRecord::TxAdmitted {
            source,
            head_block,
            seen_at_ms,
            hash,
        } => {
            buf[1] = KIND_TX_ADMITTED;
            buf[2] = source.to_code();
            buf[3] = OrderflowDropReason::None.to_code();
            buf[4..8].copy_from_slice(&head_block.to_be_bytes());
            buf[8..16].copy_from_slice(&seen_at_ms.to_be_bytes());
            buf[16..48].copy_from_slice(hash);
        }
        OrderflowJournalRecord::StateStreamAddressObserved {
            stream,
            role,
            head_block,
            seen_at_ms,
            address,
            ..
        } => {
            buf[1] = KIND_STATE_STREAM_ADDRESS_OBSERVED;
            buf[2] = stream.to_code();
            buf[3] = role.to_code();
            buf[4..8].copy_from_slice(&head_block.to_be_bytes());
            buf[8..16].copy_from_slice(&seen_at_ms.to_be_bytes());
            buf[28..48].copy_from_slice(address);
        }
        OrderflowJournalRecord::JournalGapMarker {
            gap_reason,
            head_block,
            seen_at_ms,
            dropped_count,
        } => {
            buf[1] = KIND_JOURNAL_GAP_MARKER;
            buf[2] = gap_reason.to_code();
            buf[3] = 0;
            buf[4..8].copy_from_slice(&head_block.to_be_bytes());
            buf[8..16].copy_from_slice(&seen_at_ms.to_be_bytes());
            buf[40..48].copy_from_slice(&dropped_count.to_be_bytes());
        }
        OrderflowJournalRecord::BlockWindowSealed {
            seal_reason,
            head_block,
            seen_at_ms,
            hash,
        } => {
            buf[1] = KIND_BLOCK_WINDOW_SEALED;
            buf[2] = seal_reason.to_code();
            buf[3] = 0;
            buf[4..8].copy_from_slice(&head_block.to_be_bytes());
            buf[8..16].copy_from_slice(&seen_at_ms.to_be_bytes());
            buf[16..48].copy_from_slice(hash);
        }
        OrderflowJournalRecord::BlockWindowIntegrity {
            seal_reason,
            head_block,
            run_id_hash64,
            record_count,
            content_digest28,
        } => {
            buf[1] = KIND_BLOCK_WINDOW_INTEGRITY;
            buf[2] = seal_reason.to_code();
            buf[3] = 0x01;
            buf[4..8].copy_from_slice(&head_block.to_be_bytes());
            buf[8..16].copy_from_slice(run_id_hash64);
            buf[16..20].copy_from_slice(&record_count.to_be_bytes());
            buf[20..48].copy_from_slice(content_digest28);
        }
    }
    buf
}

/// Decodes a single 48-byte binary record from `buf[offset..offset + 48]`.
pub fn decode_orderflow_record(buf: &[u8]) -> Option<OrderflowJournalRecord> {
    if buf.len() < ORDERFLOW_RECORD_BYTES || buf[0] != ORDERFLOW_RECORD_VERSION {
        return None;
    }
    let kind = buf[1];
    let byte2 = buf[2];
    let byte3 = buf[3];
    let head_block = u32::from_be_bytes([buf[4], buf[5], buf[6], buf[7]]);
    if kind == KIND_BLOCK_WINDOW_INTEGRITY {
        let seal_reason = OrderflowBlockSealReason::from_code(byte2)?;
        if byte3 != 0x01 {
            return None;
        }
        let mut run_id_hash64 = [0u8; 8];
        run_id_hash64.copy_from_slice(&buf[8..16]);
        let record_count = u32::from_be_bytes([buf[16], buf[17], buf[18], buf[19]]);
        let mut content_digest28 = [0u8; 28];
        content_digest28.copy_from_slice(&buf[20..48]);
        return Some(OrderflowJournalRecord::BlockWindowIntegrity {
            seal_reason,
            head_block,
            run_id_hash64,
            record_count,
            content_digest28,
        });
    }
    let seen_at_ms = u64::from_be_bytes([
        buf[8], buf[9], buf[10], buf[11], buf[12], buf[13], buf[14], buf[15],
    ]);
    match kind {
        KIND_HEAD_OBSERVED => {
            let mut hash = [0u8; 32];
            hash.copy_from_slice(&buf[16..48]);
            Some(OrderflowJournalRecord::HeadObserved {
                head_block,
                seen_at_ms,
                hash,
                flags: OrderflowHeadFlags::decode(byte2, byte3),
            })
        }
        KIND_TX_FILTERED_DROP => {
            let source = OrderflowTxSource::from_code(byte2)?;
            let drop_reason = OrderflowDropReason::from_code(byte3)?;
            let mut hash = [0u8; 32];
            hash.copy_from_slice(&buf[16..48]);
            Some(OrderflowJournalRecord::TxFilteredDrop {
                source,
                drop_reason,
                head_block,
                seen_at_ms,
                hash,
            })
        }
        KIND_TX_ADMITTED => {
            let source = OrderflowTxSource::from_code(byte2)?;
            let _ = OrderflowDropReason::from_code(byte3)?;
            let mut hash = [0u8; 32];
            hash.copy_from_slice(&buf[16..48]);
            Some(OrderflowJournalRecord::TxAdmitted {
                source,
                head_block,
                seen_at_ms,
                hash,
            })
        }
        KIND_STATE_STREAM_ADDRESS_OBSERVED => {
            let stream = OrderflowStateStreamName::from_code(byte2)?;
            let role = OrderflowStateStreamAddressRole::from_code(byte3)?;
            let mut address = [0u8; 20];
            address.copy_from_slice(&buf[28..48]);
            Some(OrderflowJournalRecord::StateStreamAddressObserved {
                stream,
                role,
                head_block,
                target_block: u64::from(head_block) + 1,
                seen_at_ms,
                address,
            })
        }
        KIND_JOURNAL_GAP_MARKER => {
            let gap_reason = OrderflowJournalGapReason::from_code(byte2)?;
            let dropped_count = u64::from_be_bytes([
                buf[40], buf[41], buf[42], buf[43], buf[44], buf[45], buf[46], buf[47],
            ]);
            Some(OrderflowJournalRecord::JournalGapMarker {
                gap_reason,
                head_block,
                seen_at_ms,
                dropped_count,
            })
        }
        KIND_BLOCK_WINDOW_SEALED => {
            let seal_reason = OrderflowBlockSealReason::from_code(byte2)?;
            let mut hash = [0u8; 32];
            hash.copy_from_slice(&buf[16..48]);
            Some(OrderflowJournalRecord::BlockWindowSealed {
                seal_reason,
                head_block,
                seen_at_ms,
                hash,
            })
        }
        _ => None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrderflowBufferIntegrity {
    pub records: Vec<OrderflowJournalRecord>,
    pub full_chunks: usize,
    pub truncated_tail_bytes: usize,
    pub invalid_records_skipped: usize,
}

/// Decodes a full `segment-*.bin` buffer with integrity counters matching TS `decodeOrderflowBufferWithStats`.
pub fn decode_orderflow_buffer_with_stats(bytes: &[u8]) -> OrderflowBufferIntegrity {
    let full_chunks = bytes.len() / ORDERFLOW_RECORD_BYTES;
    let truncated_tail_bytes = bytes.len() % ORDERFLOW_RECORD_BYTES;
    let mut records = Vec::with_capacity(full_chunks);
    let mut invalid_records_skipped = 0usize;
    for idx in 0..full_chunks {
        let start = idx * ORDERFLOW_RECORD_BYTES;
        let slice = &bytes[start..start + ORDERFLOW_RECORD_BYTES];
        if let Some(rec) = decode_orderflow_record(slice) {
            records.push(rec);
        } else {
            invalid_records_skipped += 1;
        }
    }
    OrderflowBufferIntegrity {
        records,
        full_chunks,
        truncated_tail_bytes,
        invalid_records_skipped,
    }
}

/// Canonical `orderflow-journal-close-receipt.json` schema matching `package-b-dryrun` 1:1.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderflowJournalCloseReceipt {
    pub schema: String,
    pub directory: String,
    pub run_id: String,
    pub run_id_hash64: String,
    pub closed_at_ms: u64,
    pub clean: bool,
    pub flush_errors: u64,
    pub dropped_by_overflow: u64,
    pub records_queued: u64,
    pub records_written: u64,
    pub min_head_block: Option<u64>,
    pub max_head_block: Option<u64>,
    pub last_sealed_head_block: Option<u64>,
    pub unpersisted_gap_blocks: Vec<u64>,
    pub last_error: Option<String>,
}

#[derive(Clone)]
struct BlockIntegrityState {
    hasher: Sha256,
    record_count: u32,
}

impl BlockIntegrityState {
    fn new(run_id_hash64: &[u8; 8], head_block: u32) -> Self {
        let mut prefix = [0u8; 12];
        prefix[..8].copy_from_slice(run_id_hash64);
        prefix[8..12].copy_from_slice(&head_block.to_be_bytes());
        let mut hasher = Sha256::new();
        hasher.update(prefix);
        Self {
            hasher,
            record_count: 0,
        }
    }
}

#[cfg(unix)]
fn set_mode(path: &Path, mode: u32) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(mode))
}

#[cfg(not(unix))]
fn set_mode(_path: &Path, _mode: u32) -> std::io::Result<()> {
    Ok(())
}

#[cfg(unix)]
fn open_append_0600(path: &Path) -> std::io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    let file = OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(path)?;
    let _ = set_mode(path, 0o600);
    Ok(file)
}

#[cfg(not(unix))]
fn open_append_0600(path: &Path) -> std::io::Result<File> {
    OpenOptions::new().create(true).append(true).open(path)
}

#[cfg(unix)]
pub(crate) fn write_atomic_0600(path: &Path, contents: &[u8], tmp_suffix: &str) -> Result<(), String> {
    use std::os::unix::fs::OpenOptionsExt;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create parent dir {}: {e}", parent.display()))?;
    }
    let tmp_path = path.with_file_name(format!(
        ".{}.tmp.{}",
        path.file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("artifact"),
        tmp_suffix
    ));
    let mut f = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&tmp_path)
        .map_err(|e| format!("failed to create temp file {}: {e}", tmp_path.display()))?;
    if let Err(e) = f.write_all(contents).and_then(|_| f.sync_data()) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("failed to write temp file {}: {e}", tmp_path.display()));
    }
    drop(f);
    fs::rename(&tmp_path, path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!(
            "failed to rename {} -> {}: {e}",
            tmp_path.display(),
            path.display()
        )
    })?;
    let _ = set_mode(path, 0o600);
    Ok(())
}

#[cfg(not(unix))]
pub(crate) fn write_atomic_0600(path: &Path, contents: &[u8], tmp_suffix: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create parent dir {}: {e}", parent.display()))?;
    }
    let tmp_path = path.with_file_name(format!(".artifact.tmp.{tmp_suffix}"));
    fs::write(&tmp_path, contents).map_err(|e| format!("write temp failed: {e}"))?;
    fs::rename(&tmp_path, path).map_err(|e| format!("rename failed: {e}"))
}

/// Pure-Rust 48-byte binary `orderflow-journal/` writer matching TS `ObservedOrderflowJournal`.
pub struct OrderflowJournalWriter {
    directory: PathBuf,
    run_id: String,
    run_id_hash64_bytes: [u8; 8],
    run_id_hash64_hex: String,
    pending_by_seg: BTreeMap<u64, Vec<[u8; ORDERFLOW_RECORD_BYTES]>>,
    integrity_by_head: HashMap<u32, BlockIntegrityState>,
    seen_ss_addresses: HashSet<(u64, OrderflowStateStreamName, OrderflowStateStreamAddressRole, [u8; 20])>,
    last_opened_head: Option<u32>,
    last_opened_hash: [u8; 32],
    min_head_block: Option<u64>,
    max_head_block: Option<u64>,
    last_sealed_head_block: Option<u64>,
    unpersisted_gap_blocks: BTreeSet<u64>,
    records_queued: u64,
    records_written: u64,
    flush_errors: u64,
    dropped_by_overflow: u64,
    last_error: Option<String>,
    closed: bool,
    final_receipt: Option<OrderflowJournalCloseReceipt>,
    final_close_error: Option<String>,
}

impl OrderflowJournalWriter {
    pub fn open(directory: PathBuf, run_id: String) -> Result<Self, String> {
        fs::create_dir_all(&directory)
            .map_err(|e| format!("create orderflow-journal dir {}: {e}", directory.display()))?;
        let _ = set_mode(&directory, 0o700);
        let (run_id_hash64_bytes, run_id_hash64_hex) = compute_orderflow_run_id_hash64(&run_id);
        Ok(Self {
            directory,
            run_id,
            run_id_hash64_bytes,
            run_id_hash64_hex,
            pending_by_seg: BTreeMap::new(),
            integrity_by_head: HashMap::new(),
            seen_ss_addresses: HashSet::new(),
            last_opened_head: None,
            last_opened_hash: [0u8; 32],
            min_head_block: None,
            max_head_block: None,
            last_sealed_head_block: None,
            unpersisted_gap_blocks: BTreeSet::new(),
            records_queued: 0,
            records_written: 0,
            flush_errors: 0,
            dropped_by_overflow: 0,
            last_error: None,
            closed: false,
            final_receipt: None,
            final_close_error: None,
        })
    }

    /// Returns the last persisted close receipt (including honest gap receipts produced when
    /// final `flush()` failed during `close_and_persist_receipts`).
    pub fn final_receipt(&self) -> Option<&OrderflowJournalCloseReceipt> {
        self.final_receipt.as_ref()
    }

    /// Returns the number of segments currently buffered in memory awaiting disk persistence.
    pub fn pending_segment_count(&self) -> usize {
        self.pending_by_seg.len()
    }

    pub fn directory(&self) -> &Path {
        &self.directory
    }

    pub fn run_id_hash64(&self) -> &str {
        &self.run_id_hash64_hex
    }

    fn enqueue(&mut self, head_block: u32, encoded: [u8; ORDERFLOW_RECORD_BYTES]) {
        let seg_base = orderflow_segment_base_block(u64::from(head_block));
        self.pending_by_seg.entry(seg_base).or_default().push(encoded);
        self.records_queued = self.records_queued.saturating_add(1);
    }

    pub fn record_head_observed(
        &mut self,
        head_block: u64,
        block_hash: [u8; 32],
        flags: OrderflowHeadFlags,
        seen_at_ms: u64,
    ) -> Result<(), String> {
        if self.closed {
            return Ok(());
        }
        let head_u32 = u32::try_from(head_block)
            .map_err(|_| format!("head_block {head_block} exceeds u32"))?;
        if head_u32 == 0 {
            return Err("head_block must be > 0".to_string());
        }
        if let Some(prev) = self.last_opened_head {
            if head_u32 > prev {
                self.last_sealed_head_block = Some(u64::from(prev));
                let seal = encode_orderflow_record(&OrderflowJournalRecord::BlockWindowSealed {
                    seal_reason: OrderflowBlockSealReason::HeadAdvanced,
                    head_block: prev,
                    seen_at_ms,
                    hash: self.last_opened_hash,
                });
                self.enqueue(prev, seal);
            }
        }
        self.last_opened_head = Some(head_u32);
        self.last_opened_hash = block_hash;
        self.min_head_block = Some(match self.min_head_block {
            Some(m) => m.min(head_block),
            None => head_block,
        });
        self.max_head_block = Some(match self.max_head_block {
            Some(m) => m.max(head_block),
            None => head_block,
        });
        let rec = encode_orderflow_record(&OrderflowJournalRecord::HeadObserved {
            head_block: head_u32,
            seen_at_ms,
            hash: block_hash,
            flags,
        });
        self.enqueue(head_u32, rec);
        Ok(())
    }

    pub fn record_tx_admitted(
        &mut self,
        head_block: u64,
        source: OrderflowTxSource,
        tx_hash: [u8; 32],
        seen_at_ms: u64,
    ) -> Result<(), String> {
        if self.closed {
            return Ok(());
        }
        let head_u32 = u32::try_from(head_block)
            .map_err(|_| format!("head_block {head_block} exceeds u32"))?;
        let rec = encode_orderflow_record(&OrderflowJournalRecord::TxAdmitted {
            source,
            head_block: head_u32,
            seen_at_ms,
            hash: tx_hash,
        });
        self.enqueue(head_u32, rec);
        Ok(())
    }

    pub fn record_tx_filtered_drop(
        &mut self,
        head_block: u64,
        source: OrderflowTxSource,
        drop_reason: OrderflowDropReason,
        tx_hash: [u8; 32],
        seen_at_ms: u64,
    ) -> Result<(), String> {
        if self.closed {
            return Ok(());
        }
        let head_u32 = u32::try_from(head_block)
            .map_err(|_| format!("head_block {head_block} exceeds u32"))?;
        let rec = encode_orderflow_record(&OrderflowJournalRecord::TxFilteredDrop {
            source,
            drop_reason,
            head_block: head_u32,
            seen_at_ms,
            hash: tx_hash,
        });
        self.enqueue(head_u32, rec);
        Ok(())
    }

    /// Records a state-stream observed address deduplicated by `(targetBlock, stream, role, address)`
    /// matching `abc-journal.ts::orderflow` first-seen uniqueness invariant.
    pub fn record_state_stream_address(
        &mut self,
        target_block: u64,
        stream_name: &str,
        role: OrderflowStateStreamAddressRole,
        address_hex: &str,
        seen_at_ms: u64,
    ) -> Result<bool, String> {
        if self.closed || target_block < 1 {
            return Ok(false);
        }
        let address = parse_hex_20(address_hex)?;
        let stream = OrderflowStateStreamName::normalize(stream_name);
        let dedup_key = (target_block, stream, role, address);
        if !self.seen_ss_addresses.insert(dedup_key) {
            return Ok(false);
        }
        let head_block = target_block - 1;
        let head_u32 = u32::try_from(head_block)
            .map_err(|_| format!("head_block {head_block} exceeds u32"))?;
        let rec = encode_orderflow_record(&OrderflowJournalRecord::StateStreamAddressObserved {
            stream,
            role,
            head_block: head_u32,
            target_block,
            seen_at_ms,
            address,
        });
        self.enqueue(head_u32, rec);
        Ok(true)
    }

    /// Records all `priced`, `stateDiff`, and non-active `withdrawn` addresses for a frame,
    /// matching `abc-journal.ts::collectAddresses` semantics 1:1.
    pub fn record_state_stream_frame_addresses(
        &mut self,
        target_block: u64,
        stream_name: &str,
        priced_addresses: &[String],
        state_diff_addresses: &[String],
        withdrawn_addresses: &[String],
        received_at_ms: u64,
    ) -> Result<usize, String> {
        if self.closed || target_block < 1 {
            return Ok(0);
        }
        let mut active: HashSet<String> = HashSet::new();
        let mut recorded = 0usize;
        for addr in priced_addresses {
            let norm = addr.trim().to_ascii_lowercase();
            active.insert(norm.clone());
            if self.record_state_stream_address(
                target_block,
                stream_name,
                OrderflowStateStreamAddressRole::Priced,
                &norm,
                received_at_ms,
            )? {
                recorded += 1;
            }
        }
        for addr in state_diff_addresses {
            let norm = addr.trim().to_ascii_lowercase();
            active.insert(norm.clone());
            if self.record_state_stream_address(
                target_block,
                stream_name,
                OrderflowStateStreamAddressRole::StateDiff,
                &norm,
                received_at_ms,
            )? {
                recorded += 1;
            }
        }
        for addr in withdrawn_addresses {
            let norm = addr.trim().to_ascii_lowercase();
            if active.contains(&norm) {
                continue;
            }
            if self.record_state_stream_address(
                target_block,
                stream_name,
                OrderflowStateStreamAddressRole::Withdrawn,
                &norm,
                received_at_ms,
            )? {
                recorded += 1;
            }
        }
        Ok(recorded)
    }

    pub fn record_gap_marker(
        &mut self,
        head_block: u64,
        gap_reason: OrderflowJournalGapReason,
        dropped_count: u64,
        seen_at_ms: u64,
    ) -> Result<(), String> {
        if self.closed {
            return Ok(());
        }
        let head_u32 = u32::try_from(head_block)
            .map_err(|_| format!("head_block {head_block} exceeds u32"))?;
        if gap_reason == OrderflowJournalGapReason::BufferOverflow {
            self.dropped_by_overflow = self.dropped_by_overflow.saturating_add(dropped_count.max(1));
        }
        let rec = encode_orderflow_record(&OrderflowJournalRecord::JournalGapMarker {
            gap_reason,
            head_block: head_u32,
            seen_at_ms,
            dropped_count,
        });
        self.enqueue(head_u32, rec);
        Ok(())
    }

    fn collect_chunk_blocks(chunks: &[[u8; ORDERFLOW_RECORD_BYTES]]) -> Vec<u64> {
        let mut blocks = Vec::new();
        for chunk in chunks {
            if chunk[1] == KIND_BLOCK_WINDOW_INTEGRITY {
                continue;
            }
            let blk = u32::from_be_bytes([chunk[4], chunk[5], chunk[6], chunk[7]]);
            blocks.push(u64::from(blk));
        }
        blocks
    }

    /// Flushes all pending 48B chunks to `segment-<base>.bin`, computing rolling SHA-256 `kind=7`
    /// integrity seals right alongside `kind=6` `block_window_sealed`.
    ///
    /// Fail-closed gap accounting (`P1-06`): if directory creation or any segment write fails,
    /// ALL unwritten segments (the failed segment AND every subsequent segment) are preserved in
    /// `pending_by_seg` AND EVERY block across ALL remaining unpersisted segments is explicitly
    /// registered in `unpersisted_gap_blocks` — NEVER silently dropping later segments!
    pub fn flush(&mut self) -> Result<(), String> {
        if self.pending_by_seg.is_empty() {
            return Ok(());
        }
        if let Err(e) = fs::create_dir_all(&self.directory) {
            self.flush_errors = self.flush_errors.saturating_add(1);
            let msg = format!(
                "create orderflow-journal dir {}: {e}",
                self.directory.display()
            );
            self.last_error = Some(msg.clone());
            for chunks in self.pending_by_seg.values() {
                for b in Self::collect_chunk_blocks(chunks) {
                    self.unpersisted_gap_blocks.insert(b);
                }
            }
            return Err(msg);
        }

        let batch = std::mem::take(&mut self.pending_by_seg);
        let mut iter = batch.into_iter();
        while let Some((seg_base, chunks)) = iter.next() {
            if chunks.is_empty() {
                continue;
            }
            let mut out_bytes: Vec<u8> = Vec::with_capacity(chunks.len() * ORDERFLOW_RECORD_BYTES);
            let mut written_count = 0u64;
            let mut integrity_chunks_added = 0u64;
            let mut blocks_in_seg: Vec<u64> = Vec::new();
            // Stage rolling SHA-256 updates on cloned per-head state so a failed disk write never
            // corrupts `self.integrity_by_head` on retry.
            let mut staged_integrity: HashMap<u32, Option<BlockIntegrityState>> = HashMap::new();

            for chunk in &chunks {
                out_bytes.extend_from_slice(chunk);
                written_count += 1;
                let kind_code = chunk[1];
                if kind_code == KIND_BLOCK_WINDOW_INTEGRITY {
                    continue;
                }
                let blk = u32::from_be_bytes([chunk[4], chunk[5], chunk[6], chunk[7]]);
                blocks_in_seg.push(u64::from(blk));
                let entry = staged_integrity.entry(blk).or_insert_with(|| {
                    Some(
                        self.integrity_by_head
                            .get(&blk)
                            .cloned()
                            .unwrap_or_else(|| {
                                BlockIntegrityState::new(&self.run_id_hash64_bytes, blk)
                            }),
                    )
                });
                let state = entry.get_or_insert_with(|| {
                    BlockIntegrityState::new(&self.run_id_hash64_bytes, blk)
                });
                state.hasher.update(chunk);
                state.record_count = state.record_count.saturating_add(1);
                if kind_code == KIND_BLOCK_WINDOW_SEALED {
                    let seal_reason = OrderflowBlockSealReason::from_code(chunk[2])
                        .unwrap_or(OrderflowBlockSealReason::HeadAdvanced);
                    let digest = state.hasher.clone().finalize();
                    let mut content_digest28 = [0u8; 28];
                    content_digest28.copy_from_slice(&digest[..28]);
                    let integrity_chunk =
                        encode_orderflow_record(&OrderflowJournalRecord::BlockWindowIntegrity {
                            seal_reason,
                            head_block: blk,
                            run_id_hash64: self.run_id_hash64_bytes,
                            record_count: state.record_count,
                            content_digest28,
                        });
                    out_bytes.extend_from_slice(&integrity_chunk);
                    integrity_chunks_added = integrity_chunks_added.saturating_add(1);
                    written_count += 1;
                    *entry = None;
                }
            }

            let seg_path = self.directory.join(orderflow_segment_filename(seg_base));
            match open_append_0600(&seg_path)
                .and_then(|mut f| f.write_all(&out_bytes).and_then(|_| f.sync_data()))
            {
                Ok(()) => {
                    for (blk, maybe_state) in staged_integrity {
                        match maybe_state {
                            Some(st) => {
                                self.integrity_by_head.insert(blk, st);
                            }
                            None => {
                                self.integrity_by_head.remove(&blk);
                            }
                        }
                    }
                    self.records_queued = self.records_queued.saturating_add(integrity_chunks_added);
                    self.records_written = self.records_written.saturating_add(written_count);
                    for b in blocks_in_seg {
                        self.unpersisted_gap_blocks.remove(&b);
                    }
                }
                Err(err) => {
                    self.flush_errors = self.flush_errors.saturating_add(1);
                    let msg = format!("flush {} failed: {err}", seg_path.display());
                    self.last_error = Some(msg.clone());
                    for b in blocks_in_seg {
                        self.unpersisted_gap_blocks.insert(b);
                    }
                    // Preserve the failed segment AND ALL subsequent unwritten segments, and
                    // explicitly register EVERY remaining unpersisted block into the gap set.
                    self.pending_by_seg.entry(seg_base).or_default().extend(chunks);
                    for (rem_seg_base, rem_chunks) in iter {
                        for b in Self::collect_chunk_blocks(&rem_chunks) {
                            self.unpersisted_gap_blocks.insert(b);
                        }
                        self.pending_by_seg
                            .entry(rem_seg_base)
                            .or_default()
                            .extend(rem_chunks);
                    }
                    return Err(msg);
                }
            }
        }
        Ok(())
    }

    pub fn health_receipt(&self, now_ms: u64, external_had_gap: bool) -> OrderflowJournalCloseReceipt {
        let unpersisted: Vec<u64> = self.unpersisted_gap_blocks.iter().copied().collect();
        let clean = !external_had_gap
            && self.flush_errors == 0
            && self.dropped_by_overflow == 0
            && unpersisted.is_empty()
            && self.records_queued == self.records_written;
        OrderflowJournalCloseReceipt {
            schema: ORDERFLOW_CLOSE_RECEIPT_SCHEMA.to_string(),
            directory: self.directory.display().to_string(),
            run_id: self.run_id.clone(),
            run_id_hash64: self.run_id_hash64_hex.clone(),
            closed_at_ms: now_ms,
            clean,
            flush_errors: self.flush_errors,
            dropped_by_overflow: self.dropped_by_overflow,
            records_queued: self.records_queued,
            records_written: self.records_written,
            min_head_block: self.min_head_block,
            max_head_block: self.max_head_block,
            last_sealed_head_block: self.last_sealed_head_block,
            unpersisted_gap_blocks: unpersisted,
            last_error: self.last_error.clone(),
        }
    }

    /// Seals the last open block (`clean_shutdown`), flushes & fsyncs all segments, and writes
    /// `orderflow-journal-close-receipt.json` atomically to both `receipt_paths`.
    ///
    /// Propagates any final `flush()` error fail-closed (`P1-06`) AFTER recording all remaining
    /// unpersisted gap blocks and writing the honest `clean=false` close receipt to disk.
    pub fn close_and_persist_receipts(
        &mut self,
        now_ms: u64,
        external_had_gap: bool,
        receipt_paths: &[&Path],
    ) -> Result<OrderflowJournalCloseReceipt, String> {
        if let Some(ref err) = self.final_close_error {
            return Err(err.clone());
        }
        if let Some(ref existing) = self.final_receipt {
            return Ok(existing.clone());
        }
        if let Some(last_head) = self.last_opened_head {
            if self.last_sealed_head_block != Some(u64::from(last_head)) {
                self.last_sealed_head_block = Some(u64::from(last_head));
                let seal = encode_orderflow_record(&OrderflowJournalRecord::BlockWindowSealed {
                    seal_reason: OrderflowBlockSealReason::CleanShutdown,
                    head_block: last_head,
                    seen_at_ms: now_ms,
                    hash: self.last_opened_hash,
                });
                self.enqueue(last_head, seal);
            }
        }
        self.closed = true;
        let flush_err = self.flush().err();
        let receipt = self.health_receipt(now_ms, external_had_gap);
        let serialized = serde_json::to_string_pretty(&receipt)
            .map_err(|e| format!("serialize orderflow close receipt failed: {e}"))?;
        let bytes = format!("{serialized}\n");
        let suffix = format!("{}-{}", std::process::id(), now_ms);
        let mut receipt_write_err: Option<String> = None;
        for target in receipt_paths {
            if let Err(e) = write_atomic_0600(target, bytes.as_bytes(), &suffix) {
                if receipt_write_err.is_none() {
                    receipt_write_err = Some(e);
                }
            }
        }
        self.final_receipt = Some(receipt.clone());
        if let Some(err) = flush_err {
            let full_err = match receipt_write_err {
                Some(re) => {
                    format!("orderflow journal final flush failed: {err}; receipt write failed: {re}")
                }
                None => format!("orderflow journal final flush failed: {err}"),
            };
            self.final_close_error = Some(full_err.clone());
            return Err(full_err);
        }
        if let Some(re) = receipt_write_err {
            self.final_close_error = Some(re.clone());
            return Err(re);
        }
        Ok(receipt)
    }
}

/// Reads and decodes every `segment-*.bin` inside `dir`, verifying zero truncation & zero invalid records.
pub fn read_orderflow_journal_dir(dir: &Path) -> Result<OrderflowBufferIntegrity, String> {
    if !dir.exists() {
        return Ok(OrderflowBufferIntegrity {
            records: Vec::new(),
            full_chunks: 0,
            truncated_tail_bytes: 0,
            invalid_records_skipped: 0,
        });
    }
    let mut seg_files: Vec<(u64, PathBuf)> = Vec::new();
    let entries = fs::read_dir(dir)
        .map_err(|e| format!("read orderflow-journal dir {}: {e}", dir.display()))?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let s = name.to_string_lossy();
        if let Some(num_str) = s.strip_prefix("segment-").and_then(|r| r.strip_suffix(".bin")) {
            if let Ok(base) = num_str.parse::<u64>() {
                seg_files.push((base, entry.path()));
            }
        }
    }
    seg_files.sort_by_key(|(b, _)| *b);
    let mut total_records = Vec::new();
    let mut full_chunks = 0usize;
    let mut truncated_tail_bytes = 0usize;
    let mut invalid_records_skipped = 0usize;
    for (_, path) in seg_files {
        let raw = fs::read(&path)
            .map_err(|e| format!("read orderflow segment {}: {e}", path.display()))?;
        let stats = decode_orderflow_buffer_with_stats(&raw);
        full_chunks += stats.full_chunks;
        truncated_tail_bytes += stats.truncated_tail_bytes;
        invalid_records_skipped += stats.invalid_records_skipped;
        total_records.extend(stats.records);
    }
    Ok(OrderflowBufferIntegrity {
        records: total_records,
        full_chunks,
        truncated_tail_bytes,
        invalid_records_skipped,
    })
}
