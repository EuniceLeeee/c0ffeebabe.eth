//! Pure-Rust bidirectional JSONL state-stream journal codec, retention/reconciliation core,
//! and single-handle disk I/O + fault-injection layer.
//!
//! Ready for direct Phase 1.5 drop-in as `listener/rust-enumerator/src/state_stream_journal.rs`.
//! - Pure Rust core: zero Node bindings
//! - Strongly typed domain structs only (zero dynamic JSON tree values)
//! - Zero raw double-quote char/byte literals (uses `0x22u8` / `'\x22'`)
//! - Zero unannotated `unwrap` / `expect` / `panic!`
//! - `#![forbid(unsafe_code)]`

#![forbid(unsafe_code)]

pub mod core {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};
    use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
    use std::fmt;

    pub const LIVE_STATE_STREAM_FRAMES_SCHEMA: &str = "state-stream-frames/v1";
    pub const DEFAULT_STATE_STREAM_FRAMES_MAX_BYTES: usize = 32 * 1024 * 1024;
    pub const DEFAULT_STATE_STREAM_SUBMITTED_FRAMES_MAX_BYTES: usize = 64 * 1024 * 1024;
    pub const DEFAULT_STATE_STREAM_FRAMES_MAX_QUEUE: usize = 256;
    pub const DEFAULT_STATE_STREAM_FRAMES_MAX_QUEUE_BYTES: usize = 32 * 1024 * 1024;
    pub const DEFAULT_SUBMITTED_POOL_MAX_ITEMS: usize = 1_024;
    pub const MAX_RECORDER_DRAIN_BATCH_BYTES: usize = 4 * 1024 * 1024;
    pub const MAX_RECORDED_GAPS_IN_MEMORY: usize = 1_024;
    pub const MAX_PENDING_GAP_MARKERS: usize = 256;
    pub const DEFAULT_BUILDER_STATE_STREAM_URL: &str =
        "wss://us-rpc.bombora.build/ws/pamm_quote_stream_v2";
    pub const DEFAULT_TITAN_EU_STATE_STREAM_URL: &str =
        "wss://eu.data.titanbuilder.xyz/ws/pamm_quote_stream_v2";
    pub const DEFAULT_BOMBORA_FEE_RECIPIENT: &str = "0x85c2e985a4fb5c3ff25ee27ee424abd851e4cb33";
    pub const DEFAULT_TITAN_FEE_RECIPIENT: &str = "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97";
    pub const WETH_MAINNET_LOWER: &str = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
    pub const BIN_REPLAY_MAGIC: &[u8; 4] = b"SSFB";
    const MAX_SAFE_INT_F64: f64 = 9_007_199_254_740_991.0;

    /// Pure-Rust ordered JSON tree used strictly at the JSONL text boundary for opaque
    /// diagnostic bags (`winningWave`, `r2WitnessFunnel`, `enumBreakdown`, `builderResponse`)
    /// and lossless unknown-field passthrough without dynamic JSON tree allocations.
    #[derive(Debug, Clone, PartialEq)]
    pub enum CoreNode {
        Null,
        Bool(bool),
        Int(i64),
        UInt(u64),
        Float(f64),
        Str(String),
        Array(Vec<CoreNode>),
        Object(Vec<(String, CoreNode)>),
    }

    impl CoreNode {
        pub fn as_object(&self) -> Option<&[(String, CoreNode)]> {
            match self {
                Self::Object(entries) => Some(entries),
                _ => None,
            }
        }
        pub fn as_array(&self) -> Option<&[CoreNode]> {
            match self {
                Self::Array(items) => Some(items),
                _ => None,
            }
        }
        pub fn as_str(&self) -> Option<&str> {
            match self {
                Self::Str(s) => Some(s.as_str()),
                _ => None,
            }
        }
        pub fn as_bool(&self) -> Option<bool> {
            match self {
                Self::Bool(b) => Some(*b),
                _ => None,
            }
        }
        pub fn as_f64(&self) -> Option<f64> {
            match self {
                Self::Int(v) => Some(*v as f64),
                Self::UInt(v) => Some(*v as f64),
                Self::Float(v) => Some(*v),
                _ => None,
            }
        }
        pub fn as_safe_i64(&self) -> Option<i64> {
            match self {
                Self::Int(v) if (*v as f64).abs() <= MAX_SAFE_INT_F64 => Some(*v),
                Self::UInt(v) if (*v as f64) <= MAX_SAFE_INT_F64 => Some(*v as i64),
                Self::Float(v) if is_safe_integer(*v) => Some(*v as i64),
                _ => None,
            }
        }
        pub fn get(&self, key: &str) -> Option<&CoreNode> {
            self.as_object()?
                .iter()
                .find(|(k, _)| k == key)
                .map(|(_, v)| v)
        }
        pub fn set_field(&mut self, key: &str, val: CoreNode) {
            if let Self::Object(entries) = self {
                if let Some((_, existing)) = entries.iter_mut().find(|(k, _)| k == key) {
                    *existing = val;
                } else {
                    entries.push((key.to_string(), val));
                }
            }
        }
        pub fn remove_field(&mut self, key: &str) {
            if let Self::Object(entries) = self {
                entries.retain(|(k, _)| k != key);
            }
        }
    }

    impl Serialize for CoreNode {
        fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
            use serde::ser::{SerializeMap, SerializeSeq};
            match self {
                Self::Null => serializer.serialize_unit(),
                Self::Bool(b) => serializer.serialize_bool(*b),
                Self::Int(v) => serializer.serialize_i64(*v),
                Self::UInt(v) => serializer.serialize_u64(*v),
                Self::Float(v) => {
                    if !v.is_finite() {
                        serializer.serialize_unit()
                    } else if *v == 0.0 {
                        serializer.serialize_i64(0)
                    } else if v.fract() == 0.0 && v.abs() <= MAX_SAFE_INT_F64 {
                        serializer.serialize_i64(*v as i64)
                    } else {
                        serializer.serialize_f64(*v)
                    }
                }
                Self::Str(s) => serializer.serialize_str(s),
                Self::Array(items) => {
                    let mut seq = serializer.serialize_seq(Some(items.len()))?;
                    for item in items {
                        seq.serialize_element(item)?;
                    }
                    seq.end()
                }
                Self::Object(entries) => {
                    let mut map = serializer.serialize_map(Some(entries.len()))?;
                    for (k, v) in entries {
                        map.serialize_entry(k, v)?;
                    }
                    map.end()
                }
            }
        }
    }

    impl<'de> Deserialize<'de> for CoreNode {
        fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
            struct CoreNodeVisitor;
            impl<'de> serde::de::Visitor<'de> for CoreNodeVisitor {
                type Value = CoreNode;
                fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                    f.write_str("a valid JSON value")
                }
                fn visit_unit<E: serde::de::Error>(self) -> Result<CoreNode, E> {
                    Ok(CoreNode::Null)
                }
                fn visit_none<E: serde::de::Error>(self) -> Result<CoreNode, E> {
                    Ok(CoreNode::Null)
                }
                fn visit_bool<E: serde::de::Error>(self, v: bool) -> Result<CoreNode, E> {
                    Ok(CoreNode::Bool(v))
                }
                fn visit_i64<E: serde::de::Error>(self, v: i64) -> Result<CoreNode, E> {
                    Ok(CoreNode::Int(v))
                }
                fn visit_u64<E: serde::de::Error>(self, v: u64) -> Result<CoreNode, E> {
                    Ok(CoreNode::UInt(v))
                }
                fn visit_f64<E: serde::de::Error>(self, v: f64) -> Result<CoreNode, E> {
                    Ok(CoreNode::Float(v))
                }
                fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<CoreNode, E> {
                    Ok(CoreNode::Str(v.to_string()))
                }
                fn visit_string<E: serde::de::Error>(self, v: String) -> Result<CoreNode, E> {
                    Ok(CoreNode::Str(v))
                }
                fn visit_seq<A: serde::de::SeqAccess<'de>>(
                    self,
                    mut seq: A,
                ) -> Result<CoreNode, A::Error> {
                    let mut out = Vec::new();
                    while let Some(elem) = seq.next_element()? {
                        out.push(elem);
                    }
                    Ok(CoreNode::Array(out))
                }
                fn visit_map<A: serde::de::MapAccess<'de>>(
                    self,
                    mut map: A,
                ) -> Result<CoreNode, A::Error> {
                    let mut out: Vec<(String, CoreNode)> = Vec::new();
                    while let Some((k, v)) = map.next_entry::<String, CoreNode>()? {
                        if let Some((_, existing)) = out.iter_mut().find(|(ek, _)| ek == &k) {
                            *existing = v;
                        } else {
                            out.push((k, v));
                        }
                    }
                    Ok(CoreNode::Object(out))
                }
            }
            deserializer.deserialize_any(CoreNodeVisitor)
        }
    }

    pub fn is_safe_integer(v: f64) -> bool {
        v.is_finite() && v.fract() == 0.0 && v.abs() <= MAX_SAFE_INT_F64
    }

    pub fn js_trim(s: &str) -> &str {
        s.trim_matches(|c: char| c.is_whitespace() || c == '\u{FEFF}')
    }

    pub fn is_full_hash_64(s: &str) -> bool {
        let bytes = s.as_bytes();
        bytes.len() == 66
            && bytes[0] == b'0'
            && bytes[1] == b'x'
            && bytes[2..].iter().all(|b| b.is_ascii_hexdigit())
    }

    pub fn is_valid_address_40(s: &str) -> bool {
        let bytes = s.as_bytes();
        bytes.len() == 42
            && bytes[0] == b'0'
            && bytes[1] == b'x'
            && bytes[2..].iter().all(|b| b.is_ascii_hexdigit())
    }

    pub fn is_precompile_or_zero_address(addr_lower: &str) -> bool {
        if !is_valid_address_40(addr_lower) {
            return true;
        }
        addr_lower.as_bytes()[2..40].iter().all(|&b| b == b'0')
    }

    pub fn normalize_state_diff_word(raw: &str) -> Option<String> {
        let bytes = raw.as_bytes();
        if bytes.len() < 3
            || bytes.len() > 66
            || bytes[0] != b'0'
            || bytes[1] != b'x'
            || !bytes[2..].iter().all(|b| b.is_ascii_hexdigit())
        {
            return None;
        }
        let hex_len = bytes.len() - 2;
        let mut out = String::with_capacity(66);
        out.push_str("0x");
        for _ in 0..(64 - hex_len) {
            out.push('0');
        }
        for &b in &bytes[2..] {
            out.push((b.to_ascii_lowercase()) as char);
        }
        Some(out)
    }

    /// Strict 4+ digit segment path formatter (`state-stream-frames.jsonl`, `.0001.jsonl`, ...).
    pub fn segment_path(base_path: &str, segment_index: f64) -> String {
        if !is_safe_integer(segment_index) || segment_index <= 0.0 {
            return base_path.to_string();
        }
        let idx = segment_index as u64;
        if let Some(stem) = base_path.strip_suffix(".jsonl") {
            format!("{stem}.{idx:04}.jsonl")
        } else {
            format!("{base_path}.{idx:04}")
        }
    }

    /// Matches `^<stem>\.(\d{4,})\.jsonl$` (or `^<base>\.(\d{4,})$` if base lacks `.jsonl`).
    pub fn parse_segment_index_from_filename(base_name: &str, candidate_name: &str) -> Option<u32> {
        if candidate_name == base_name {
            return Some(0);
        }
        let digits = if let Some(stem) = base_name.strip_suffix(".jsonl") {
            candidate_name
                .strip_prefix(stem)?
                .strip_prefix('.')?
                .strip_suffix(".jsonl")?
        } else {
            candidate_name.strip_prefix(base_name)?.strip_prefix('.')?
        };
        if digits.len() < 4 || !digits.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let idx = digits.parse::<u32>().ok()?;
        (idx >= 1).then_some(idx)
    }

    pub fn js_to_fixed(x: f64, digits: usize) -> String {
        if !x.is_finite() {
            return if x.is_nan() {
                "NaN".to_string()
            } else if x.is_sign_negative() {
                "-Infinity".to_string()
            } else {
                "Infinity".to_string()
            };
        }
        if x == 0.0 {
            return if digits == 0 {
                "0".to_string()
            } else {
                format!("0.{}", "0".repeat(digits))
            };
        }
        let abs = x.abs();
        let neg = x.is_sign_negative();
        let pow10 = 10f64.powi(digits as i32);
        if abs < 1e12 && digits <= 6 {
            let two_pow = (1u64 << (digits + 1)) as f64;
            let half_pow = (1u64 << digits) as f64;
            if (abs * two_pow).fract() == 0.0 && (abs * half_pow).fract() == 0.5 {
                let rounded = (abs * pow10).ceil() as u128;
                let div = 10u128.pow(digits as u32);
                let int_part = rounded / div;
                let frac_part = rounded % div;
                let sign = if neg { "-" } else { "" };
                return if digits == 0 {
                    format!("{sign}{int_part}")
                } else {
                    format!("{sign}{int_part}.{frac_part:0width$}", width = digits)
                };
            }
        }
        format!("{x:.digits$}")
    }

    // ---- Domain Types (100% Strongly Typed, Zero Dynamic JSON) ---------------------------------

    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JournalBusinessKey {
        #[serde(skip_serializing_if = "Option::is_none")]
        pub run_id: Option<String>,
        pub stream_name: String,
        pub connection_epoch: i64,
        pub seq: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub target_block: Option<Option<i64>>,
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum RecordingGapReason {
        QueueFull,
        WriteError,
        TruncatedTail,
        MalformedRecord,
        MissingSegment,
        MissingCloseMarker,
        UncleanClose,
        CountMismatch,
        MissingLifecycle,
        MissingCorrelationEpoch,
    }

    impl RecordingGapReason {
        pub fn parse_str(s: &str) -> Option<Self> {
            match s {
                "queue_full" => Some(Self::QueueFull),
                "write_error" => Some(Self::WriteError),
                "truncated_tail" => Some(Self::TruncatedTail),
                "malformed_record" => Some(Self::MalformedRecord),
                "missing_segment" => Some(Self::MissingSegment),
                "missing_close_marker" => Some(Self::MissingCloseMarker),
                "unclean_close" => Some(Self::UncleanClose),
                "count_mismatch" => Some(Self::CountMismatch),
                "missing_lifecycle" => Some(Self::MissingLifecycle),
                "missing_correlation_epoch" => Some(Self::MissingCorrelationEpoch),
                _ => None,
            }
        }
        pub fn as_str(self) -> &'static str {
            match self {
                Self::QueueFull => "queue_full",
                Self::WriteError => "write_error",
                Self::TruncatedTail => "truncated_tail",
                Self::MalformedRecord => "malformed_record",
                Self::MissingSegment => "missing_segment",
                Self::MissingCloseMarker => "missing_close_marker",
                Self::UncleanClose => "unclean_close",
                Self::CountMismatch => "count_mismatch",
                Self::MissingLifecycle => "missing_lifecycle",
                Self::MissingCorrelationEpoch => "missing_correlation_epoch",
            }
        }
    }

    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RecordingGapRecord {
        pub reason: RecordingGapReason,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub run_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub stream_name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub segment_index: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub segment_path: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub first_key: Option<JournalBusinessKey>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub last_key: Option<JournalBusinessKey>,
        pub lost_count: i64,
        pub timestamp_ms: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub error_message: Option<String>,
    }

    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RecorderCloseMarker {
        #[serde(skip_serializing_if = "Option::is_none")]
        pub run_id: Option<String>,
        pub final_segment_index: i64,
        pub recorded_frames: i64,
        pub recorded_unparented_frames: i64,
        pub recorded_submitted_frames: i64,
        pub recorded_submitted_marks: i64,
        pub recorded_lifecycle_events: i64,
        pub write_errors: i64,
        pub queue_dropped: i64,
        pub clean: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub closed_at_ms: Option<i64>,
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum RecordedR2QuoteSource {
        Probed,
        Cached,
        Failed,
        Deferred,
        Capped,
    }

    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RecordedR2QuoteFact {
        pub edge_id: String,
        pub source: RecordedR2QuoteSource,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub amount_in: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub amount_out: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub witnessed_slot_count: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub unwitnessed_account_read: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub reason: Option<String>,
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum RecordedEnumTableRole {
        Active,
        Passive,
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum RecordedEnumTableStatus {
        Admitted,
        DroppedDisabled,
        DroppedNoSlot,
        DroppedUnvalued,
        DroppedConflictActive,
        DroppedZeroQuote,
    }

    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RecordedEnumTableEdgeFact {
        pub edge_id: String,
        pub role: RecordedEnumTableRole,
        pub status: RecordedEnumTableStatus,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub improved: Option<bool>,
    }

    #[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RecordedEnumCandidateFact {
        pub edge_ids: Vec<String>,
        pub hops: u64,
        pub in_bucket_rank: u64,
        pub merged_rank: u64,
        pub spread_bps: f64,
        pub selected: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub filter_reason: Option<String>,
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum RecordedAmountExecutionStatus {
        Ok,
        Revert,
        NotRun,
        Unknown,
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum RecordedAmountPhase {
        Coarse,
        Fine,
        Whale,
    }

    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RecordedCycleAmountFact {
        pub amount_in_raw: String,
        pub status: RecordedAmountExecutionStatus,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub gross_profit_weth: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub gas_used: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub est_net_wei: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub phase: Option<RecordedAmountPhase>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub reason: Option<String>,
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum RecordedCycleMode {
        Parametric,
        NonParametricFallback,
        DirectBatch,
        NotRun,
    }

    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RecordedCycleExecutionFact {
        pub cycle_index: u64,
        pub route_id: String,
        pub edge_ids: Vec<String>,
        pub flash_token: String,
        pub profit_token: String,
        pub mode: RecordedCycleMode,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub funding_group_count: Option<u64>,
        pub amounts: Vec<RecordedCycleAmountFact>,
    }

    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RecordedCompilationMetrics {
        pub actual_compiles: u64,
        pub template_reuses: u64,
        pub batch_fallbacks: u64,
        pub per_cycle_fallbacks: u64,
    }

    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RecordedSelfHealFacts {
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        pub triggered_edges: Vec<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        pub missing_probe_edges: Vec<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub force_refresh_count: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub epoch: Option<u64>,
    }

    #[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RecordedEvaluationFacts {
        pub r2_quotes: Vec<RecordedR2QuoteFact>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub enum_table: Option<Vec<RecordedEnumTableEdgeFact>>,
        pub enum_candidates: Vec<RecordedEnumCandidateFact>,
        pub cycle_executions: Vec<RecordedCycleExecutionFact>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub compilation: Option<RecordedCompilationMetrics>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub self_heal: Option<RecordedSelfHealFacts>,
    }

    impl RecordedEvaluationFacts {
        /// `P0-D2`: Merges dynamic RFQ cycle executions directly into the SAME
        /// `frame_lifecycle.recordingFacts.cycleExecutions` list (never emitting illegal
        /// `dynamic_rfq_executions` record types).
        pub fn merge_dynamic_rfq_executions(
            &mut self,
            rfq_cycles: Vec<RecordedCycleExecutionFact>,
        ) {
            for (next_idx, mut cyc) in (self.cycle_executions.len() as u64..).zip(rfq_cycles) {
                for amt in &mut cyc.amounts {
                    if matches!(
                        amt.status,
                        RecordedAmountExecutionStatus::NotRun
                            | RecordedAmountExecutionStatus::Unknown
                    ) {
                        amt.gross_profit_weth = None;
                        amt.gas_used = None;
                        amt.est_net_wei = None;
                    }
                }
                cyc.cycle_index = next_idx;
                self.cycle_executions.push(cyc);
            }
        }
    }

    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RecordedStreamConnectivityEvent {
        #[serde(skip_serializing_if = "Option::is_none")]
        pub run_id: Option<String>,
        pub stream_name: String,
        pub connection_epoch: i64,
        pub connected: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub reason: Option<String>,
        pub received_at_ms: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub target_block: Option<Option<i64>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub parent_block: Option<Option<i64>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub parent_block_hash: Option<Option<String>>,
    }

    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RecordedFrameKeepaliveEvent {
        #[serde(skip_serializing_if = "Option::is_none")]
        pub run_id: Option<String>,
        pub stream_name: String,
        pub connection_epoch: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub seq: Option<i64>,
        pub received_at_ms: i64,
        pub earliest_expires_at_ms: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub target_block: Option<Option<i64>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub parent_block: Option<Option<i64>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub parent_block_hash: Option<Option<String>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub state_diff_digest: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub venue_input_digests: Option<BTreeMap<String, String>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub venue_expires_at_ms: Option<BTreeMap<String, i64>>,
    }

    #[derive(Debug, Clone, PartialEq)]
    pub struct JournalFrameRecord {
        pub run_id: Option<String>,
        pub stream_name: String,
        pub connection_epoch: i64,
        pub seq: i64,
        pub parent_block: Option<i64>,
        pub parent_block_hash: Option<String>,
        pub parent_timestamp_sec: Option<i64>,
        pub observed_head_block: Option<i64>,
        pub observed_head_hash: Option<String>,
        pub unparented_reason: Option<String>,
        pub submitted: bool,
        pub submission_id: Option<String>,
        pub wave: Option<i64>,
        pub frame: CoreNode,
    }

    #[derive(Debug, Clone, PartialEq)]
    pub struct JournalLifecycleRecord {
        pub run_id: Option<String>,
        pub stream_name: String,
        pub connection_epoch: i64,
        pub seq: i64,
        pub target_block: Option<Option<i64>>,
        pub parent_block: Option<Option<i64>>,
        pub parent_block_hash: Option<Option<String>>,
        pub lifecycle_outcome: String,
        pub recorded_at_ms: Option<i64>,
        pub received_at_ms: Option<i64>,
        pub reason: Option<String>,
        pub eval_outcome: Option<String>,
        pub eval_ms: Option<f64>,
        pub preempted_by_seq: Option<i64>,
        pub coalesced_by_seq: Option<i64>,
        pub submission_id: Option<String>,
        pub signal_id: Option<String>,
        pub wave: Option<i64>,
        pub revision: Option<Option<i64>>,
        pub disposition: Option<String>,
        pub winning_wave: Option<CoreNode>,
        pub r2_witness_funnel: Option<CoreNode>,
        pub enum_breakdown: Option<CoreNode>,
        pub recording_facts: Option<RecordedEvaluationFacts>,
        pub builder_response: Option<CoreNode>,
    }

    /// Strongly-typed bidirectional JSONL journal record supporting all 8/9 canonical record types.
    /// Explicitly rejects illegal `dynamic_rfq_executions`.
    #[derive(Debug, Clone, PartialEq)]
    pub enum JournalRecord {
        Policy {
            run_id: Option<String>,
            stream_name: String,
            policy: CoreNode,
        },
        StreamConnectivity(Box<RecordedStreamConnectivityEvent>),
        FrameKeepalive(Box<RecordedFrameKeepaliveEvent>),
        Frame(Box<JournalFrameRecord>),
        FrameLifecycle(Box<JournalLifecycleRecord>),
        FrameSubmittedMark {
            run_id: Option<String>,
            stream_name: String,
            connection_epoch: i64,
            target_block: i64,
            parent_block: i64,
            parent_block_hash: String,
            seq: i64,
            submission_id: Option<String>,
            wave: Option<i64>,
        },
        RecordingGap(Box<RecordingGapRecord>),
        RecorderClose(Box<RecorderCloseMarker>),
    }

    // ---- P0-C9: SSFB Binary Replay Decoder (Bounds-checked BEFORE Vec::with_capacity) ----------

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct SsfbDecodedReplay {
        pub stream_name: String,
        pub now_ms: Option<u64>,
        pub venue_ttl_ms: Option<u64>,
        pub strict_wire_protocol: bool,
        pub wall_clock_1x: bool,
        pub evaluate: bool,
        pub events: Vec<(u64, String)>,
    }

    fn read_u16_le(buf: &[u8], off: usize, label: &str) -> Result<u16, String> {
        let slice = buf
            .get(off..off + 2)
            .ok_or_else(|| format!("truncated SSFB {label}"))?;
        let arr: [u8; 2] = slice
            .try_into()
            .map_err(|_| format!("truncated SSFB {label}"))?;
        Ok(u16::from_le_bytes(arr))
    }

    fn read_u32_le(buf: &[u8], off: usize, label: &str) -> Result<u32, String> {
        let slice = buf
            .get(off..off + 4)
            .ok_or_else(|| format!("truncated SSFB {label}"))?;
        let arr: [u8; 4] = slice
            .try_into()
            .map_err(|_| format!("truncated SSFB {label}"))?;
        Ok(u32::from_le_bytes(arr))
    }

    fn read_u64_le(buf: &[u8], off: usize, label: &str) -> Result<u64, String> {
        let slice = buf
            .get(off..off + 8)
            .ok_or_else(|| format!("truncated SSFB {label}"))?;
        let arr: [u8; 8] = slice
            .try_into()
            .map_err(|_| format!("truncated SSFB {label}"))?;
        Ok(u64::from_le_bytes(arr))
    }

    /// `P0-C9`: Decodes `SSFB` binary replay payloads. Strictly checks
    /// `event_count.checked_mul(12) <= remaining` BEFORE `Vec::with_capacity(event_count)`.
    pub fn decode_binary_block_frames_payload(payload: &[u8]) -> Result<SsfbDecodedReplay, String> {
        if payload.len() < 30 || payload.get(..4) != Some(BIN_REPLAY_MAGIC.as_slice()) {
            return Err("truncated or invalid SSFB binary replay header".to_string());
        }
        let version = read_u16_le(payload, 4, "version")?;
        if version != 1 {
            return Err(format!("unsupported SSFB version {version}"));
        }
        let flags = read_u16_le(payload, 6, "flags")?;
        let base_now_ms = read_u64_le(payload, 8, "base_now_ms")?;
        let venue_ttl_ms = read_u64_le(payload, 16, "venue_ttl_ms")?;
        let slen = usize::from(read_u16_le(payload, 24, "stream_name_len")?);
        let mut off = 26usize;
        let name_end = off
            .checked_add(slen)
            .ok_or_else(|| "SSFB stream_name_len overflow".to_string())?;
        let count_end = name_end
            .checked_add(4)
            .ok_or_else(|| "SSFB header length overflow".to_string())?;
        if count_end > payload.len() {
            return Err("truncated SSFB stream name".to_string());
        }
        let stream_name = std::str::from_utf8(
            payload
                .get(off..name_end)
                .ok_or_else(|| "truncated SSFB stream name".to_string())?,
        )
        .map_err(|e| format!("invalid SSFB stream name utf8: {e}"))?
        .to_string();
        off = name_end;
        let event_count = read_u32_le(payload, off, "event_count")? as usize;
        off += 4;
        let remaining = payload.len().saturating_sub(off);
        let min_bytes = event_count
            .checked_mul(12)
            .ok_or_else(|| "SSFB event_count overflow".to_string())?;
        if min_bytes > remaining {
            return Err(format!(
                "truncated SSFB event list: need at least {min_bytes} bytes for {event_count} events, only {remaining} remaining"
            ));
        }
        let mut events = Vec::with_capacity(event_count);
        for _ in 0..event_count {
            let hdr_end = off
                .checked_add(12)
                .ok_or_else(|| "SSFB event offset overflow".to_string())?;
            if hdr_end > payload.len() {
                return Err("truncated SSFB event header".to_string());
            }
            let ts = read_u64_le(payload, off, "event ts")?;
            let rlen = read_u32_le(payload, off + 8, "event len")? as usize;
            off = hdr_end;
            let raw_end = off
                .checked_add(rlen)
                .ok_or_else(|| "SSFB event payload length overflow".to_string())?;
            if raw_end > payload.len() {
                return Err("truncated SSFB event payload".to_string());
            }
            let raw = std::str::from_utf8(
                payload
                    .get(off..raw_end)
                    .ok_or_else(|| "truncated SSFB event payload".to_string())?,
            )
            .map_err(|e| format!("invalid SSFB event utf8: {e}"))?
            .to_string();
            off = raw_end;
            events.push((ts, raw));
        }
        Ok(SsfbDecodedReplay {
            stream_name,
            now_ms: (base_now_ms > 0).then_some(base_now_ms),
            venue_ttl_ms: (venue_ttl_ms > 0).then_some(venue_ttl_ms),
            strict_wire_protocol: (flags & 4) != 0,
            wall_clock_1x: (flags & 1) != 0,
            evaluate: (flags & 2) != 0,
            events,
        })
    }

    // ---- P0-D3: Dual-Pool Retention Policy (32 MiB Ordinary / 64 MiB Dedicated Submitted) ------

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct DualPoolRetentionConfig {
        pub ordinary_max_items: usize,
        pub ordinary_max_bytes: usize,
        pub submitted_max_items: usize,
        pub submitted_max_bytes: usize,
    }

    impl Default for DualPoolRetentionConfig {
        fn default() -> Self {
            Self {
                ordinary_max_items: DEFAULT_STATE_STREAM_FRAMES_MAX_QUEUE,
                ordinary_max_bytes: DEFAULT_STATE_STREAM_FRAMES_MAX_BYTES,
                submitted_max_items: DEFAULT_SUBMITTED_POOL_MAX_ITEMS,
                submitted_max_bytes: DEFAULT_STATE_STREAM_SUBMITTED_FRAMES_MAX_BYTES,
            }
        }
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum DualPoolAdmission {
        Admitted,
        RejectedOrdinaryPoolFull,
        RejectedSubmittedPoolFull,
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
    pub struct DualPoolCounters {
        pub ordinary_queued_items: usize,
        pub ordinary_queued_bytes: usize,
        pub submitted_queued_items: usize,
        pub submitted_queued_bytes: usize,
        pub ordinary_dropped: u64,
        pub submitted_dropped: u64,
    }

    /// Dedicated dual-pool retention state: ordinary frames draw strictly from the ordinary pool
    /// (`32 MiB`) and NEVER touch or evict the dedicated submitted-frame pool (`64 MiB`).
    #[derive(Debug, Clone)]
    pub struct DualPoolRetentionState {
        pub config: DualPoolRetentionConfig,
        pub counters: DualPoolCounters,
    }

    impl DualPoolRetentionState {
        pub fn new(config: DualPoolRetentionConfig) -> Self {
            Self {
                config,
                counters: DualPoolCounters::default(),
            }
        }

        pub fn try_admit(
            &mut self,
            is_submitted: bool,
            is_meta_marker: bool,
            byte_len: usize,
        ) -> DualPoolAdmission {
            if is_meta_marker {
                return DualPoolAdmission::Admitted;
            }
            if is_submitted {
                let items_full =
                    self.counters.submitted_queued_items >= self.config.submitted_max_items;
                let bytes_full = self.counters.submitted_queued_items > 0
                    && self
                        .counters
                        .submitted_queued_bytes
                        .saturating_add(byte_len)
                        > self.config.submitted_max_bytes;
                if items_full || bytes_full {
                    self.counters.submitted_dropped += 1;
                    return DualPoolAdmission::RejectedSubmittedPoolFull;
                }
                self.counters.submitted_queued_items += 1;
                self.counters.submitted_queued_bytes = self
                    .counters
                    .submitted_queued_bytes
                    .saturating_add(byte_len);
                DualPoolAdmission::Admitted
            } else {
                let items_full =
                    self.counters.ordinary_queued_items >= self.config.ordinary_max_items;
                let bytes_full = self.counters.ordinary_queued_items > 0
                    && self.counters.ordinary_queued_bytes.saturating_add(byte_len)
                        > self.config.ordinary_max_bytes;
                if items_full || bytes_full {
                    self.counters.ordinary_dropped += 1;
                    return DualPoolAdmission::RejectedOrdinaryPoolFull;
                }
                self.counters.ordinary_queued_items += 1;
                self.counters.ordinary_queued_bytes =
                    self.counters.ordinary_queued_bytes.saturating_add(byte_len);
                DualPoolAdmission::Admitted
            }
        }

        pub fn on_dequeued(&mut self, is_submitted: bool, is_meta_marker: bool, byte_len: usize) {
            if is_meta_marker {
                return;
            }
            if is_submitted {
                self.counters.submitted_queued_items =
                    self.counters.submitted_queued_items.saturating_sub(1);
                self.counters.submitted_queued_bytes = self
                    .counters
                    .submitted_queued_bytes
                    .saturating_sub(byte_len);
            } else {
                self.counters.ordinary_queued_items =
                    self.counters.ordinary_queued_items.saturating_sub(1);
                self.counters.ordinary_queued_bytes =
                    self.counters.ordinary_queued_bytes.saturating_sub(byte_len);
            }
        }

        pub fn total_queued_items(&self) -> usize {
            self.counters.ordinary_queued_items + self.counters.submitted_queued_items
        }

        pub fn total_queued_bytes(&self) -> usize {
            self.counters.ordinary_queued_bytes + self.counters.submitted_queued_bytes
        }
    }

    // ---- Sensitive Key Scrubbing (never persist credentials/wsUrl) -----------------------------

    pub fn is_sensitive_key(k: &str) -> bool {
        k.eq_ignore_ascii_case("wsHeaders")
            || k.eq_ignore_ascii_case("ws_headers")
            || k.eq_ignore_ascii_case("wsUrl")
            || k.eq_ignore_ascii_case("ws_url")
            || k.eq_ignore_ascii_case("authorization")
            || k.eq_ignore_ascii_case("privateKey")
            || k.eq_ignore_ascii_case("private_key")
            || k.eq_ignore_ascii_case("apiKey")
            || k.eq_ignore_ascii_case("api_key")
            || k.eq_ignore_ascii_case("clientSecret")
            || k.eq_ignore_ascii_case("client_secret")
    }

    pub fn scrub_sensitive_node(node: &mut CoreNode) {
        match node {
            CoreNode::Object(entries) => {
                entries.retain(|(k, _)| !is_sensitive_key(k));
                let strip_not_run = entries.iter().any(|(k, v)| {
                    k == "status" && matches!(v.as_str(), Some("not_run" | "unknown"))
                });
                if strip_not_run {
                    entries.retain(|(k, _)| {
                        k != "grossProfitWeth" && k != "gasUsed" && k != "estNetWei"
                    });
                }
                for (_, v) in entries.iter_mut() {
                    scrub_sensitive_node(v);
                }
            }
            CoreNode::Array(items) => {
                for item in items.iter_mut() {
                    scrub_sensitive_node(item);
                }
            }
            _ => {}
        }
    }

    // ---- serializeBackrunRecordingFacts --------------------------------------------------------

    fn is_signed_int_str(s: &str) -> bool {
        let bytes = s.as_bytes();
        let rest = if bytes.first() == Some(&b'-') {
            &bytes[1..]
        } else {
            bytes
        };
        !rest.is_empty() && rest.iter().all(|b| b.is_ascii_digit())
    }

    fn node_to_optional_bigint_str(v: &CoreNode) -> Option<String> {
        match v {
            CoreNode::Int(n) => Some(n.to_string()),
            CoreNode::UInt(n) => Some(n.to_string()),
            CoreNode::Float(f) if f.is_finite() => {
                let t = f.trunc();
                if t == 0.0 {
                    Some("0".to_string())
                } else if t.abs() < 1e21 && t.abs() <= (i128::MAX as f64) {
                    Some((t as i128).to_string())
                } else {
                    Some(format!("{t:e}").replace('e', "e+").replace("e+-", "e-"))
                }
            }
            CoreNode::Str(s) => {
                let trimmed = js_trim(s);
                is_signed_int_str(trimmed).then(|| trimmed.to_string())
            }
            _ => None,
        }
    }

    fn node_to_finite_nonneg_u64(v: &CoreNode) -> Option<u64> {
        match v {
            CoreNode::Int(n) if *n >= 0 => Some(*n as u64),
            CoreNode::UInt(n) => Some(*n),
            CoreNode::Float(f) if f.is_finite() && *f >= 0.0 => Some(f.trunc() as u64),
            _ => None,
        }
    }

    pub fn serialize_recording_facts_core(
        raw_facts: Option<&CoreNode>,
        raw_diagnostics: Option<&CoreNode>,
        include_self_heal: bool,
    ) -> Option<RecordedEvaluationFacts> {
        let rec = raw_facts.and_then(CoreNode::as_object);
        let d_rec = raw_diagnostics.and_then(CoreNode::as_object);
        if rec.is_none() && d_rec.is_none() {
            return None;
        }
        let get_rec = |k: &str| rec.and_then(|m| m.iter().find(|(ek, _)| ek == k).map(|(_, v)| v));
        let mut r2_quotes = Vec::new();
        if let Some(arr) = get_rec("r2Quotes").and_then(CoreNode::as_array) {
            for item in arr {
                let Some(_) = item.as_object() else { continue };
                let Some(edge_id) = item.get("edgeId").and_then(CoreNode::as_str) else {
                    continue;
                };
                if edge_id.is_empty() {
                    continue;
                }
                let source = match item.get("source").and_then(CoreNode::as_str) {
                    Some("probed") => RecordedR2QuoteSource::Probed,
                    Some("cached") => RecordedR2QuoteSource::Cached,
                    Some("failed") => RecordedR2QuoteSource::Failed,
                    Some("deferred") => RecordedR2QuoteSource::Deferred,
                    Some("capped") => RecordedR2QuoteSource::Capped,
                    _ => RecordedR2QuoteSource::Probed,
                };
                r2_quotes.push(RecordedR2QuoteFact {
                    edge_id: edge_id.to_string(),
                    source,
                    amount_in: item.get("amountIn").and_then(node_to_optional_bigint_str),
                    amount_out: item.get("amountOut").and_then(node_to_optional_bigint_str),
                    witnessed_slot_count: item
                        .get("witnessedSlotCount")
                        .and_then(node_to_finite_nonneg_u64),
                    unwitnessed_account_read: item
                        .get("unwitnessedAccountRead")
                        .and_then(CoreNode::as_bool),
                    reason: item
                        .get("reason")
                        .and_then(CoreNode::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string),
                });
            }
        }

        let mut enum_table = Vec::new();
        if let Some(arr) = get_rec("enumTable").and_then(CoreNode::as_array) {
            for item in arr {
                let Some(_) = item.as_object() else { continue };
                let Some(edge_id) = item.get("edgeId").and_then(CoreNode::as_str) else {
                    continue;
                };
                if edge_id.is_empty() {
                    continue;
                }
                let role = if item.get("role").and_then(CoreNode::as_str) == Some("passive") {
                    RecordedEnumTableRole::Passive
                } else {
                    RecordedEnumTableRole::Active
                };
                let status = match item.get("status").and_then(CoreNode::as_str) {
                    Some("admitted") => RecordedEnumTableStatus::Admitted,
                    Some("dropped_disabled") => RecordedEnumTableStatus::DroppedDisabled,
                    Some("dropped_no_slot") => RecordedEnumTableStatus::DroppedNoSlot,
                    Some("dropped_unvalued") => RecordedEnumTableStatus::DroppedUnvalued,
                    Some("dropped_conflict_active") => {
                        RecordedEnumTableStatus::DroppedConflictActive
                    }
                    Some("dropped_zero_quote") => RecordedEnumTableStatus::DroppedZeroQuote,
                    _ => RecordedEnumTableStatus::Admitted,
                };
                enum_table.push(RecordedEnumTableEdgeFact {
                    edge_id: edge_id.to_string(),
                    role,
                    status,
                    improved: item.get("improved").and_then(CoreNode::as_bool),
                });
            }
        }

        let mut enum_candidates = Vec::new();
        if let Some(arr) = get_rec("enumCandidates").and_then(CoreNode::as_array) {
            for item in arr {
                let Some(_) = item.as_object() else { continue };
                let edge_ids: Vec<String> = item
                    .get("edgeIds")
                    .and_then(CoreNode::as_array)
                    .map(|a| {
                        a.iter()
                            .filter_map(|e| e.as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default();
                let hops = item
                    .get("hops")
                    .and_then(node_to_finite_nonneg_u64)
                    .unwrap_or(edge_ids.len() as u64);
                let in_bucket_rank = item
                    .get("inBucketRank")
                    .and_then(node_to_finite_nonneg_u64)
                    .unwrap_or(0);
                let merged_rank = item
                    .get("mergedRank")
                    .and_then(node_to_finite_nonneg_u64)
                    .unwrap_or(0);
                let spread_bps = item
                    .get("spreadBps")
                    .and_then(CoreNode::as_f64)
                    .filter(|v| v.is_finite())
                    .unwrap_or(0.0);
                let selected = item.get("selected").and_then(CoreNode::as_bool) == Some(true);
                let filter_reason = item
                    .get("filterReason")
                    .and_then(CoreNode::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                enum_candidates.push(RecordedEnumCandidateFact {
                    edge_ids,
                    hops,
                    in_bucket_rank,
                    merged_rank,
                    spread_bps,
                    selected,
                    filter_reason,
                });
            }
        }

        let mut cycle_executions = Vec::new();
        if let Some(arr) = get_rec("cycleExecutions").and_then(CoreNode::as_array) {
            for item in arr {
                let Some(_) = item.as_object() else { continue };
                let edge_ids: Vec<String> = item
                    .get("edgeIds")
                    .and_then(CoreNode::as_array)
                    .map(|a| {
                        a.iter()
                            .filter_map(|e| e.as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default();
                let mode = match item.get("mode").and_then(CoreNode::as_str) {
                    Some("parametric") => RecordedCycleMode::Parametric,
                    Some("non_parametric_fallback") => RecordedCycleMode::NonParametricFallback,
                    Some("direct_batch") => RecordedCycleMode::DirectBatch,
                    _ => RecordedCycleMode::NotRun,
                };
                let mut amounts = Vec::new();
                if let Some(a_arr) = item.get("amounts").and_then(CoreNode::as_array) {
                    for a in a_arr {
                        let Some(_) = a.as_object() else { continue };
                        let amount_in_raw = a
                            .get("amountInRaw")
                            .and_then(node_to_optional_bigint_str)
                            .unwrap_or_else(|| "0".to_string());
                        let status = match a.get("status").and_then(CoreNode::as_str) {
                            Some("ok") => RecordedAmountExecutionStatus::Ok,
                            Some("revert") => RecordedAmountExecutionStatus::Revert,
                            Some("not_run") => RecordedAmountExecutionStatus::NotRun,
                            _ => RecordedAmountExecutionStatus::Unknown,
                        };
                        let phase = match a.get("phase").and_then(CoreNode::as_str) {
                            Some("coarse") => Some(RecordedAmountPhase::Coarse),
                            Some("fine") => Some(RecordedAmountPhase::Fine),
                            Some("whale") => Some(RecordedAmountPhase::Whale),
                            _ => None,
                        };
                        let reason = a
                            .get("reason")
                            .and_then(CoreNode::as_str)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string);
                        let (gross_profit_weth, gas_used, est_net_wei) = if matches!(
                            status,
                            RecordedAmountExecutionStatus::NotRun
                                | RecordedAmountExecutionStatus::Unknown
                        ) {
                            (None, None, None)
                        } else {
                            (
                                a.get("grossProfitWeth")
                                    .and_then(node_to_optional_bigint_str),
                                a.get("gasUsed").and_then(node_to_optional_bigint_str),
                                a.get("estNetWei").and_then(node_to_optional_bigint_str),
                            )
                        };
                        amounts.push(RecordedCycleAmountFact {
                            amount_in_raw,
                            status,
                            gross_profit_weth,
                            gas_used,
                            est_net_wei,
                            phase,
                            reason,
                        });
                    }
                }
                let cycle_index = item
                    .get("cycleIndex")
                    .and_then(node_to_finite_nonneg_u64)
                    .unwrap_or(cycle_executions.len() as u64);
                let route_id = item
                    .get("routeId")
                    .and_then(CoreNode::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| edge_ids.join("->"));
                let flash_token = item
                    .get("flashToken")
                    .and_then(CoreNode::as_str)
                    .unwrap_or("")
                    .to_string();
                let profit_token = item
                    .get("profitToken")
                    .and_then(CoreNode::as_str)
                    .unwrap_or("")
                    .to_string();
                let funding_group_count = item
                    .get("fundingGroupCount")
                    .and_then(node_to_finite_nonneg_u64);
                cycle_executions.push(RecordedCycleExecutionFact {
                    cycle_index,
                    route_id,
                    edge_ids,
                    flash_token,
                    profit_token,
                    mode,
                    funding_group_count,
                    amounts,
                });
            }
        }

        let comp_obj = get_rec("compilation")
            .and_then(CoreNode::as_object)
            .or(d_rec);
        let get_comp = |k: &str| {
            comp_obj
                .and_then(|m| m.iter().find(|(ek, _)| ek == k).map(|(_, v)| v))
                .and_then(node_to_finite_nonneg_u64)
        };
        let ac = get_comp("actualCompiles");
        let tr = get_comp("templateReuses");
        let bf = get_comp("batchFallbacks");
        let pcf = get_comp("perCycleFallbacks");
        let compilation = if ac.is_some() || tr.is_some() || bf.is_some() || pcf.is_some() {
            Some(RecordedCompilationMetrics {
                actual_compiles: ac.unwrap_or(0),
                template_reuses: tr.unwrap_or(0),
                batch_fallbacks: bf.unwrap_or(0),
                per_cycle_fallbacks: pcf.unwrap_or(0),
            })
        } else {
            None
        };

        let self_heal = if include_self_heal {
            get_rec("selfHeal").and_then(|sh| {
                let _ = sh.as_object()?;
                let triggered_edges: Vec<String> = sh
                    .get("triggeredEdges")
                    .and_then(CoreNode::as_array)
                    .map(|a| {
                        a.iter()
                            .filter_map(|e| e.as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default();
                let missing_probe_edges: Vec<String> = sh
                    .get("missingProbeEdges")
                    .and_then(CoreNode::as_array)
                    .map(|a| {
                        a.iter()
                            .filter_map(|e| e.as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default();
                let force_refresh_count = sh
                    .get("forceRefreshCount")
                    .and_then(node_to_finite_nonneg_u64);
                let epoch = sh.get("epoch").and_then(node_to_finite_nonneg_u64);
                if triggered_edges.is_empty()
                    && missing_probe_edges.is_empty()
                    && force_refresh_count.is_none()
                    && epoch.is_none()
                {
                    None
                } else {
                    Some(RecordedSelfHealFacts {
                        triggered_edges,
                        missing_probe_edges,
                        force_refresh_count,
                        epoch,
                    })
                }
            })
        } else {
            None
        };

        if r2_quotes.is_empty()
            && enum_table.is_empty()
            && enum_candidates.is_empty()
            && cycle_executions.is_empty()
            && compilation.is_none()
            && self_heal.is_none()
        {
            return None;
        }
        Some(RecordedEvaluationFacts {
            r2_quotes,
            enum_table: (!enum_table.is_empty()).then_some(enum_table),
            enum_candidates,
            cycle_executions,
            compilation,
            self_heal,
        })
    }

    // ---- resolveFrameLifecycleReason -----------------------------------------------------------

    fn js_collapse_ws_trim_utf16_512(s: &str) -> String {
        let mut collapsed = String::with_capacity(s.len().min(512));
        let mut in_ws = false;
        let mut started = false;
        for ch in s.chars() {
            if ch.is_whitespace() || ch == '\u{FEFF}' {
                if started {
                    in_ws = true;
                }
            } else {
                if in_ws {
                    collapsed.push(' ');
                    in_ws = false;
                }
                started = true;
                collapsed.push(ch);
            }
        }
        let mut units = 0usize;
        let mut byte_end = collapsed.len();
        for (idx, ch) in collapsed.char_indices() {
            let need = ch.len_utf16();
            if units + need > 512 {
                byte_end = idx;
                break;
            }
            units += need;
        }
        collapsed.truncate(byte_end);
        collapsed
    }

    #[derive(Debug, Clone)]
    pub struct LifecycleReasonInput {
        pub lifecycle_outcome: String,
        pub stopped_abort: bool,
        pub eval_outcome: String,
        pub error_message: Option<String>,
        pub abort_reason: Option<String>,
        pub has_round2: bool,
        pub has_round3a: bool,
        pub has_round3b: bool,
    }

    pub fn resolve_lifecycle_reason_core(input: &LifecycleReasonInput) -> Option<String> {
        if input.stopped_abort {
            return Some("runner_stopped_inflight".to_string());
        }
        let clean_error = input
            .error_message
            .as_deref()
            .map(js_collapse_ws_trim_utf16_512)
            .unwrap_or_default();
        let clean_abort = input
            .abort_reason
            .as_deref()
            .map(js_collapse_ws_trim_utf16_512)
            .unwrap_or_default();
        if input.lifecycle_outcome == "eval_error" || input.eval_outcome == "rpc_error" {
            if !clean_error.is_empty() {
                return Some(clean_error);
            }
            if !clean_abort.is_empty() {
                return Some(clean_abort);
            }
            let stage = if input.has_round3b {
                "r3b"
            } else if input.has_round3a {
                "r3a"
            } else if input.has_round2 {
                "r2"
            } else {
                "eval"
            };
            return Some(format!("{stage}:rpc_error_unspecified"));
        }
        if input.lifecycle_outcome == "deadline_exceeded" {
            if !clean_abort.is_empty() {
                return Some(clean_abort);
            }
            if !clean_error.is_empty() {
                return Some(clean_error);
            }
        }
        if input.lifecycle_outcome == "preempted" && !clean_abort.is_empty() {
            return Some(clean_abort);
        }
        None
    }

    // ---- formatStateStreamReportLogLine --------------------------------------------------------

    fn normalize_bigint_decimal_str(raw: &str) -> String {
        let s = js_trim(raw);
        let (neg, digits) = if let Some(rest) = s.strip_prefix('-') {
            (true, rest)
        } else if let Some(rest) = s.strip_prefix('+') {
            (false, rest)
        } else {
            (false, s)
        };
        let stripped = digits.trim_start_matches('0');
        if stripped.is_empty() {
            "0".to_string()
        } else if neg {
            format!("-{stripped}")
        } else {
            stripped.to_string()
        }
    }

    fn is_positive_bigint_str(raw: &str) -> bool {
        let norm = normalize_bigint_decimal_str(raw);
        !norm.starts_with('-') && norm != "0"
    }

    fn fmt_num_js(v: f64) -> String {
        if !v.is_finite() {
            return if v.is_nan() {
                "NaN".to_string()
            } else if v.is_sign_negative() {
                "-Infinity".to_string()
            } else {
                "Infinity".to_string()
            };
        }
        if v == 0.0 {
            return "0".to_string();
        }
        let neg = v.is_sign_negative();
        let ax = v.abs();
        let sign = if neg { "-" } else { "" };
        if !(1e-6..1e21).contains(&ax) {
            let sci = format!("{ax:e}");
            if let Some((mant, exp)) = sci.split_once('e') {
                if exp.starts_with('-') {
                    return format!("{sign}{mant}e{exp}");
                }
                return format!("{sign}{mant}e+{exp}");
            }
            return format!("{sign}{sci}");
        }
        if ax.fract() == 0.0 && ax <= (u128::MAX as f64) {
            format!("{sign}{}", ax as u128)
        } else {
            format!("{v}")
        }
    }

    #[derive(Debug, Clone)]
    pub struct ReportLogLineInput {
        pub stream_name: String,
        pub seq: f64,
        pub active_venue_count: f64,
        pub slot_count: f64,
        pub target_block: f64,
        pub outcome: String,
        pub probed_edges_count: f64,
        pub overlay_candidates_count: f64,
        pub total_ms: f64,
        pub round2_ms: Option<f64>,
        pub enumerate_ms: Option<f64>,
        pub enumerate_seed_ms: Option<f64>,
        pub enumerate_rust_ms: Option<f64>,
        pub closure_wait_ms: Option<f64>,
        pub closure_fb: bool,
        pub round3a_ms: Option<f64>,
        pub round3b_ms: Option<f64>,
        pub r2_cache_hit: Option<f64>,
        pub r2_wit_hit: Option<f64>,
        pub r2_dirty: Option<f64>,
        pub r2_cap: Option<f64>,
        pub r2_unwit: Option<f64>,
        pub best_gross_weth: Option<String>,
        pub best_gas_used: Option<String>,
        pub lowered_mode: Option<String>,
        pub lowered_saved_gas: Option<String>,
        pub received_at_ms: f64,
        pub queued_at_ms: f64,
        pub eval_started_at_ms: f64,
        pub first_wave_ready_at_ms: Option<f64>,
        pub coarse_amounts_by_cycle: Option<Vec<f64>>,
        pub coarse_winner_enum_rank: Option<f64>,
        pub round2_max_rpc: Option<f64>,
        pub round2_rpc_crit: Option<f64>,
        pub round2_prep: Option<f64>,
        pub round2_waves: Option<f64>,
        pub round2_retry: Option<f64>,
        pub round2_solo: Option<f64>,
        pub round2_loc_hit: Option<f64>,
        pub round2_loc_fb: Option<f64>,
        pub round2_loc_ms: Option<f64>,
        pub round3a_max_rpc: Option<f64>,
        pub round3a_rpc_crit: Option<f64>,
        pub round3a_prep: Option<f64>,
        pub round3a_build: Option<f64>,
        pub round3a_comp: Option<f64>,
        pub round3a_tmpl: Option<f64>,
        pub round3a_dec: Option<f64>,
        pub round3a_waves: Option<f64>,
        pub round3a_retry: Option<f64>,
        pub round3a_fb: Option<f64>,
        pub r3a_rust_ms: Option<f64>,
        pub r3a_trials: Option<f64>,
        pub r3a_l2: Option<f64>,
    }

    pub fn format_report_log_line_core(i: &ReportLogLineInput) -> String {
        let mut s = format!(
            "stream={} seq={} target={} outcome={} venues={} slots={} probed={} cycles={} total={}ms",
            i.stream_name,
            fmt_num_js(i.seq),
            fmt_num_js(i.target_block),
            i.outcome,
            fmt_num_js(i.active_venue_count),
            fmt_num_js(i.slot_count),
            fmt_num_js(i.probed_edges_count),
            fmt_num_js(i.overlay_candidates_count),
            js_to_fixed(i.total_ms, 1),
        );
        if let Some(v) = i.round2_ms {
            s.push_str(&format!(" r2={}ms", js_to_fixed(v, 1)));
        }
        if let Some(v) = i.r2_cache_hit {
            s.push_str(&format!(" r2CacheHit={}", fmt_num_js(v)));
        }
        if let Some(v) = i.r2_wit_hit {
            s.push_str(&format!(" r2WitHit={}", fmt_num_js(v)));
        }
        if let Some(v) = i.r2_dirty {
            s.push_str(&format!(" r2Dirty={}", fmt_num_js(v)));
        }
        if let Some(v) = i.r2_cap {
            s.push_str(&format!(" r2Cap={}", fmt_num_js(v)));
        }
        if let Some(v) = i.r2_unwit.filter(|&x| x > 0.0) {
            s.push_str(&format!(" r2Unwit={}", fmt_num_js(v)));
        }
        if let Some(v) = i.enumerate_ms {
            s.push_str(&format!(
                " enum={}ms(seed={},rust={})",
                js_to_fixed(v, 1),
                js_to_fixed(i.enumerate_seed_ms.unwrap_or(0.0), 1),
                js_to_fixed(i.enumerate_rust_ms.unwrap_or(0.0), 1),
            ));
        }
        if let Some(v) = i.closure_wait_ms {
            s.push_str(&format!(" closureWait={}ms", js_to_fixed(v, 1)));
        }
        if i.closure_fb {
            s.push_str(" closureFb=1");
        }
        if let Some(v) = i.round3a_ms {
            s.push_str(&format!(" r3a={}ms", js_to_fixed(v, 1)));
        }
        if let Some(v) = i.round3b_ms {
            s.push_str(&format!(" r3b={}ms", js_to_fixed(v, 1)));
        }
        match (&i.best_gross_weth, &i.best_gas_used) {
            (Some(bg), Some(gas)) if is_positive_bigint_str(bg) => {
                s.push_str(&format!(
                    " bestGross={} gas={}",
                    normalize_bigint_decimal_str(bg),
                    normalize_bigint_decimal_str(gas)
                ));
            }
            _ => {}
        }
        if let Some(lm) = i.lowered_mode.as_deref().filter(|m| !m.is_empty()) {
            let saved = i
                .lowered_saved_gas
                .as_deref()
                .map(normalize_bigint_decimal_str)
                .unwrap_or_else(|| "0".to_string());
            s.push_str(&format!(" lowered={lm} savedGas={saved}"));
        }
        s.push_str(&format!(
            " receivedAtMs={} queuedAtMs={} evalStartedAtMs={} queueMs={}",
            fmt_num_js(i.received_at_ms),
            fmt_num_js(i.queued_at_ms),
            fmt_num_js(i.eval_started_at_ms),
            fmt_num_js(i.eval_started_at_ms - i.queued_at_ms),
        ));
        if let Some(v) = i.first_wave_ready_at_ms {
            s.push_str(&format!(" firstWaveReadyAtMs={}", fmt_num_js(v)));
        }
        if let Some(arr) = &i.coarse_amounts_by_cycle {
            let joined: Vec<String> = arr.iter().map(|&n| fmt_num_js(n)).collect();
            s.push_str(&format!(" coarseCounts={}", joined.join(",")));
        }
        if let Some(v) = i.coarse_winner_enum_rank {
            s.push_str(&format!(" coarseWinnerRank={}", fmt_num_js(v)));
        }
        if let Some(v) = i.round2_max_rpc {
            s.push_str(&format!(" r2MaxRpc={}ms", js_to_fixed(v, 1)));
        }
        if let Some(v) = i.round2_rpc_crit {
            s.push_str(&format!(" r2RpcCrit={}ms", js_to_fixed(v, 1)));
        }
        if let Some(v) = i.round2_prep.filter(|&x| x >= 1.0) {
            s.push_str(&format!(" r2Prep={}ms", js_to_fixed(v, 1)));
        }
        if let Some(v) = i.round2_waves.filter(|&x| x > 1.0) {
            s.push_str(&format!(" r2Waves={}", fmt_num_js(v)));
        }
        if let Some(v) = i.round2_retry.filter(|&x| x > 0.0) {
            s.push_str(&format!(" r2Retry={}", fmt_num_js(v)));
        }
        if let Some(v) = i.round2_solo.filter(|&x| x > 0.0) {
            s.push_str(&format!(" r2Solo={}", fmt_num_js(v)));
        }
        if let Some(v) = i.round2_loc_hit.filter(|&x| x > 0.0) {
            s.push_str(&format!(" r2LocHit={}", fmt_num_js(v)));
        }
        if let Some(v) = i.round2_loc_fb.filter(|&x| x > 0.0) {
            s.push_str(&format!(" r2LocFb={}", fmt_num_js(v)));
        }
        if let Some(v) = i.round2_loc_ms.filter(|&x| x > 0.0) {
            s.push_str(&format!(" r2LocMs={}ms", js_to_fixed(v, 1)));
        }
        if let Some(v) = i.round3a_max_rpc {
            s.push_str(&format!(" r3aMaxRpc={}ms", js_to_fixed(v, 1)));
        }
        if let Some(v) = i.round3a_rpc_crit {
            s.push_str(&format!(" r3aRpcCrit={}ms", js_to_fixed(v, 1)));
        }
        if let Some(v) = i.round3a_prep.filter(|&x| x >= 1.0) {
            s.push_str(&format!(" r3aPrep={}ms", js_to_fixed(v, 1)));
        }
        if let Some(v) = i.round3a_build {
            s.push_str(&format!(" r3aBuild={}ms", js_to_fixed(v, 1)));
        }
        if let Some(v) = i.round3a_comp {
            s.push_str(&format!(" r3aComp={}ms", js_to_fixed(v, 1)));
        }
        if let Some(v) = i.round3a_tmpl {
            s.push_str(&format!(" r3aTmpl={}ms", js_to_fixed(v, 1)));
        }
        if let Some(v) = i.round3a_dec.filter(|&x| x >= 0.5) {
            s.push_str(&format!(" r3aDec={}ms", js_to_fixed(v, 1)));
        }
        if let Some(v) = i.round3a_waves.filter(|&x| x > 1.0) {
            s.push_str(&format!(" r3aWaves={}", fmt_num_js(v)));
        }
        if let Some(v) = i.round3a_retry.filter(|&x| x > 0.0) {
            s.push_str(&format!(" r3aRetry={}", fmt_num_js(v)));
        }
        if let Some(v) = i.round3a_fb.filter(|&x| x > 0.0) {
            s.push_str(&format!(" r3aFb={}", fmt_num_js(v)));
        }
        if let Some(v) = i.r3a_rust_ms {
            s.push_str(&format!(" r3aRustMs={}ms", js_to_fixed(v, 1)));
        }
        if let Some(v) = i.r3a_trials {
            s.push_str(&format!(" r3aTrials={}", fmt_num_js(v)));
        }
        if let Some(v) = i.r3a_l2 {
            s.push_str(&format!(" r3aL2={}", fmt_num_js(v)));
        }
        s
    }

    // ---- StateDiff Sanitization, Strict P0-C9 Validation & Historical Snapshot Normalization ---

    pub type CanonicalStateDiff = BTreeMap<String, BTreeMap<String, String>>;

    /// `P0-C9`: Fail-closed strict validation of `mergedStateDiff` — NEVER `.unwrap_or_default()`.
    pub fn validate_merged_state_diff_strict(raw: &CoreNode) -> Result<CanonicalStateDiff, String> {
        let entries = raw
            .as_object()
            .ok_or_else(|| "mergedStateDiff must be a JSON object".to_string())?;
        let mut out: CanonicalStateDiff = BTreeMap::new();
        for (addr, acc) in entries {
            if !is_valid_address_40(addr) {
                return Err(format!("invalid mergedStateDiff address: {addr}"));
            }
            let acc_obj = acc
                .as_object()
                .ok_or_else(|| format!("mergedStateDiff account {addr} must be an object"))?;
            let slot_entries = if let Some(sd) = acc.get("stateDiff") {
                sd.as_object()
                    .ok_or_else(|| format!("mergedStateDiff[{addr}].stateDiff must be an object"))?
            } else {
                acc_obj
            };
            let mut slot_map = BTreeMap::new();
            for (slot_k, slot_v) in slot_entries {
                let s_norm = normalize_state_diff_word(slot_k)
                    .ok_or_else(|| format!("invalid stateDiff slot key {slot_k}"))?;
                let v_str = slot_v
                    .as_str()
                    .ok_or_else(|| format!("stateDiff slot {slot_k} value must be hex string"))?;
                let v_norm = normalize_state_diff_word(v_str)
                    .ok_or_else(|| format!("invalid stateDiff slot value {v_str}"))?;
                slot_map.insert(s_norm, v_norm);
            }
            out.insert(addr.to_ascii_lowercase(), slot_map);
        }
        Ok(out)
    }

    pub fn sanitize_raw_state_diff(
        raw_diff: Option<&CoreNode>,
        protected_addresses: &[String],
    ) -> (CanonicalStateDiff, usize) {
        let Some(entries) = raw_diff.and_then(CoreNode::as_object) else {
            return (BTreeMap::new(), 0);
        };
        if entries.is_empty() {
            return (BTreeMap::new(), 0);
        }
        let mut protected: HashSet<String> = HashSet::new();
        protected.insert(WETH_MAINNET_LOWER.to_string());
        for a in protected_addresses {
            if is_valid_address_40(a) {
                protected.insert(a.to_ascii_lowercase());
            }
        }
        let mut collected: CanonicalStateDiff = BTreeMap::new();
        for (raw_addr, val) in entries {
            let Some(acc_obj) = val.as_object() else {
                continue;
            };
            if !is_valid_address_40(raw_addr) {
                continue;
            }
            let addr = raw_addr.to_ascii_lowercase();
            if is_precompile_or_zero_address(&addr) || protected.contains(&addr) {
                continue;
            }
            let slot_source = val
                .get("stateDiff")
                .and_then(CoreNode::as_object)
                .unwrap_or(acc_obj);
            let mut kept = 0usize;
            for (raw_slot, raw_val) in slot_source {
                let Some(slot) = normalize_state_diff_word(raw_slot) else {
                    continue;
                };
                let Some(val_s) = raw_val.as_str().and_then(normalize_state_diff_word) else {
                    continue;
                };
                collected
                    .entry(addr.clone())
                    .or_default()
                    .insert(slot, val_s);
                kept += 1;
            }
            if kept == 0 {
                collected.remove(&addr);
            }
        }
        let slot_count: usize = collected.values().map(BTreeMap::len).sum();
        (collected, slot_count)
    }

    pub fn compute_state_diff_digest(state_diff: &CanonicalStateDiff) -> String {
        if state_diff.is_empty() {
            return "none".to_string();
        }
        let mut buf = String::new();
        buf.push('{');
        let mut first_addr = true;
        for (addr, slots) in state_diff {
            if slots.is_empty() {
                continue;
            }
            if !first_addr {
                buf.push(',');
            }
            first_addr = false;
            buf.push('\x22');
            buf.push_str(&addr.to_ascii_lowercase());
            buf.push('\x22');
            buf.push_str(":{");
            let mut first_slot = true;
            for (slot, val) in slots {
                if !first_slot {
                    buf.push(',');
                }
                first_slot = false;
                buf.push('\x22');
                buf.push_str(slot);
                buf.push('\x22');
                buf.push(':');
                buf.push('\x22');
                buf.push_str(val);
                buf.push('\x22');
            }
            buf.push('}');
        }
        buf.push('}');
        if first_addr {
            return "none".to_string();
        }
        format!("0x{:x}", alloy_primitives::keccak256(buf.as_bytes()))
    }

    pub fn state_diff_to_core_node(diff: &CanonicalStateDiff) -> CoreNode {
        CoreNode::Object(
            diff.iter()
                .map(|(a, slots)| {
                    (
                        a.clone(),
                        CoreNode::Object(
                            slots
                                .iter()
                                .map(|(s, v)| (s.clone(), CoreNode::Str(v.clone())))
                                .collect(),
                        ),
                    )
                })
                .collect(),
        )
    }

    pub fn normalize_historical_snapshot_core(
        frame: &CoreNode,
        default_stream_name: &str,
        protected_addresses: &[String],
    ) -> CoreNode {
        let raw_sn = frame
            .get("streamName")
            .and_then(CoreNode::as_str)
            .unwrap_or(default_stream_name);
        let trimmed = js_trim(raw_sn);
        let stream_name = if trimmed.is_empty() {
            "bombora".to_string()
        } else {
            trimmed.to_string()
        };
        let is_titan = stream_name.starts_with("titan");
        let ws_url = frame
            .get("wsUrl")
            .and_then(CoreNode::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| {
                if is_titan {
                    DEFAULT_TITAN_EU_STATE_STREAM_URL.to_string()
                } else {
                    DEFAULT_BUILDER_STATE_STREAM_URL.to_string()
                }
            });
        let fee_recipient = frame
            .get("feeRecipient")
            .and_then(CoreNode::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| {
                if is_titan {
                    DEFAULT_TITAN_FEE_RECIPIENT.to_string()
                } else {
                    DEFAULT_BOMBORA_FEE_RECIPIENT.to_string()
                }
            });
        let raw_diff = frame
            .get("mergedStateDiff")
            .or_else(|| frame.get("stateDiff"));
        let (merged_diff, slot_count) = sanitize_raw_state_diff(raw_diff, protected_addresses);
        let read_str_vec = |k: &str| -> Vec<String> {
            frame
                .get(k)
                .and_then(CoreNode::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(|x| x.as_str().map(|s| s.to_lowercase()))
                        .collect()
                })
                .unwrap_or_default()
        };
        let state_diff_addrs_raw = read_str_vec("stateDiffAddresses");
        let state_diff_addresses: Vec<String> = if !state_diff_addrs_raw.is_empty() {
            state_diff_addrs_raw
        } else {
            merged_diff.keys().cloned().collect()
        };
        let priced_raw = read_str_vec("pricedAddresses");
        let priced_addresses: Vec<String> = if !priced_raw.is_empty() {
            priced_raw
        } else {
            state_diff_addresses.clone()
        };
        let withdrawn_addresses = read_str_vec("withdrawnAddresses");
        let conflicting_addresses = read_str_vec("conflictingAddresses");
        let state_diff_digest = frame
            .get("stateDiffDigest")
            .and_then(CoreNode::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| compute_state_diff_digest(&merged_diff));
        let received_at = frame
            .get("receivedAtMs")
            .cloned()
            .unwrap_or(CoreNode::Int(0));
        let earliest_exp = frame
            .get("earliestExpiresAtMs")
            .cloned()
            .unwrap_or(CoreNode::Int(0));
        let merged_node = state_diff_to_core_node(&merged_diff);
        let venues: Vec<CoreNode> = match frame.get("venues").and_then(CoreNode::as_array) {
            Some(v) if !v.is_empty() => v.to_vec(),
            _ if slot_count > 0 => {
                let quote_addr = priced_addresses
                    .first()
                    .or_else(|| state_diff_addresses.first())
                    .map(|s| CoreNode::Str(s.clone()))
                    .unwrap_or(CoreNode::Null);
                vec![CoreNode::Object(vec![
                    (
                        "venueKey".into(),
                        CoreNode::Str(format!("{stream_name}:historical-venue")),
                    ),
                    ("quoteAddress".into(), quote_addr),
                    ("maker".into(), CoreNode::Str("historical-recorded".into())),
                    ("pricedAddresses".into(), str_vec_node(&priced_addresses)),
                    (
                        "stateDiffAddresses".into(),
                        str_vec_node(&state_diff_addresses),
                    ),
                    ("stateDiff".into(), merged_node.clone()),
                    (
                        "inputDigest".into(),
                        CoreNode::Str(state_diff_digest.clone()),
                    ),
                    ("updatedAtMs".into(), received_at.clone()),
                    ("expiresAtMs".into(), earliest_exp.clone()),
                ])]
            }
            _ => Vec::new(),
        };
        let venue_input_digests = match frame.get("venueInputDigests") {
            Some(v) if v.as_object().is_some() => v.clone(),
            _ => {
                let mut map_entries: Vec<(String, CoreNode)> = Vec::new();
                for v in &venues {
                    if let (Some(k), Some(d)) = (
                        v.get("venueKey").and_then(CoreNode::as_str),
                        v.get("inputDigest").and_then(CoreNode::as_str),
                    ) {
                        if let Some((_, ex)) = map_entries.iter_mut().find(|(ek, _)| ek == k) {
                            *ex = CoreNode::Str(d.to_string());
                        } else {
                            map_entries.push((k.to_string(), CoreNode::Str(d.to_string())));
                        }
                    }
                }
                CoreNode::Object(map_entries)
            }
        };
        let has_trusted = frame
            .get("hasTrustedMetadata")
            .and_then(CoreNode::as_bool)
            .unwrap_or(!venues.is_empty() && slot_count > 0);
        let conn_epoch = frame
            .get("connectionEpoch")
            .cloned()
            .filter(|v| !matches!(v, CoreNode::Null))
            .unwrap_or(CoreNode::Int(1));
        let target_slot = frame.get("targetSlot").cloned().unwrap_or(CoreNode::Null);
        CoreNode::Object(vec![
            ("streamName".into(), CoreNode::Str(stream_name)),
            ("wsUrl".into(), CoreNode::Str(ws_url)),
            ("connectionEpoch".into(), conn_epoch),
            (
                "seq".into(),
                frame.get("seq").cloned().unwrap_or(CoreNode::Int(0)),
            ),
            (
                "targetBlock".into(),
                frame
                    .get("targetBlock")
                    .cloned()
                    .unwrap_or(CoreNode::Int(0)),
            ),
            ("targetSlot".into(), target_slot),
            ("feeRecipient".into(), CoreNode::Str(fee_recipient)),
            ("hasTrustedMetadata".into(), CoreNode::Bool(has_trusted)),
            ("receivedAtMs".into(), received_at),
            ("earliestExpiresAtMs".into(), earliest_exp),
            (
                "activeVenueCount".into(),
                CoreNode::UInt(venues.len() as u64),
            ),
            ("venues".into(), CoreNode::Array(venues)),
            ("pricedAddresses".into(), str_vec_node(&priced_addresses)),
            (
                "stateDiffAddresses".into(),
                str_vec_node(&state_diff_addresses),
            ),
            (
                "withdrawnAddresses".into(),
                str_vec_node(&withdrawn_addresses),
            ),
            (
                "conflictingAddresses".into(),
                str_vec_node(&conflicting_addresses),
            ),
            ("mergedStateDiff".into(), merged_node),
            ("stateDiffDigest".into(), CoreNode::Str(state_diff_digest)),
            ("slotCount".into(), CoreNode::UInt(slot_count as u64)),
            ("venueInputDigests".into(), venue_input_digests),
        ])
    }

    fn str_vec_node(xs: &[String]) -> CoreNode {
        CoreNode::Array(xs.iter().map(|s| CoreNode::Str(s.clone())).collect())
    }

    // ---- Streaming Multi-Segment JSONL Parser & Reconciliation Core ----------------------------

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum ParserMode {
        /// Full Wave C mode: supports all 8/9 record types (`policy`, `stream_connectivity`,
        /// `frame_keepalive`, `frame`, `frame_lifecycle`, `frame_submitted_mark`, `recording_gap`,
        /// `correlation_gap`, `recorder_close`), rejects illegal `dynamic_rfq_executions`, and
        /// enforces `P0-C9` strict `mergedStateDiff` validation.
        WaveCStrict,
        /// Exact `HEAD = 3d8636c5` TS `StateStreamFramesStreamParser` compatibility mode.
        TsHeadCompat,
    }

    #[derive(Debug, Clone, Default)]
    pub struct StreamParserOptions {
        pub target_blocks: Option<HashSet<i64>>,
        pub from_block: Option<f64>,
        pub to_block: Option<f64>,
        pub max_frames_per_bundle: Option<f64>,
        pub require_close_marker: bool,
        pub require_lifecycle_coverage: bool,
        pub mode: Option<ParserMode>,
    }

    #[derive(Debug, Clone, Default)]
    pub struct FeedLineMeta {
        pub segment_path: Option<String>,
        pub segment_index: Option<i64>,
        pub is_last_line_of_segment: bool,
    }

    struct MutableFrameEntry {
        run_id: Option<String>,
        base_frame: CoreNode,
        seq: i64,
        received_at_ms: f64,
        connection_epoch: i64,
        submitted: bool,
        submission_ids: Vec<String>,
    }

    struct RawBucket {
        target_block: i64,
        parent_block: i64,
        parent_block_hash: String,
        parent_timestamp_sec: Option<i64>,
        stream_name: String,
        frames_order: Vec<String>,
        frames_by_key: HashMap<String, MutableFrameEntry>,
        pending_marks_by_key: HashMap<String, Vec<String>>,
        max_received_at_ms: f64,
    }

    #[derive(Debug, Clone)]
    pub struct ParsedBundleSummary {
        pub parent_block: i64,
        pub parent_block_hash: String,
        pub parent_timestamp_sec: Option<i64>,
        pub stream_name: String,
        pub policy: Option<CoreNode>,
        pub frames: Vec<CoreNode>,
    }

    #[derive(Debug, Clone)]
    pub struct ParsedStats {
        pub total_lines: usize,
        pub policy_lines: usize,
        pub parsed_frames: usize,
        pub unparented_frames: usize,
        pub lifecycle_lines: usize,
        pub keepalive_lines: usize,
        pub connectivity_lines: usize,
        pub gap_marker_lines: usize,
        pub malformed_lines: usize,
        pub truncated_tail_lines: usize,
        pub duplicate_frames_skipped: usize,
        pub missing_lifecycle_frames: usize,
        pub skipped_out_of_filter: usize,
        pub blocks_covered: usize,
        pub streams_covered: Vec<String>,
    }

    #[derive(Debug, Clone)]
    pub struct ParsedJournalOutput {
        pub bundles: Vec<ParsedBundleSummary>,
        pub unparented_frames: Vec<CoreNode>,
        pub lifecycle_order: Vec<String>,
        pub lifecycle_by_key: HashMap<String, Vec<CoreNode>>,
        pub keepalive_events: Vec<RecordedFrameKeepaliveEvent>,
        pub connectivity_events: Vec<RecordedStreamConnectivityEvent>,
        pub missing_lifecycle_keys: Vec<String>,
        pub close_marker: Option<RecorderCloseMarker>,
        pub recording_gaps: Vec<RecordingGapRecord>,
        pub has_incomplete_data: bool,
        pub completeness_status: &'static str,
        pub truncated: bool,
        pub segment_files_read: Vec<String>,
        pub stats: ParsedStats,
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct ReconciliationSummary {
        pub expected_ingress_keys: Option<usize>,
        pub readback_unique_frame_keys: usize,
        pub duplicate_frame_keys_skipped: usize,
        pub missing_keys: Vec<String>,
        pub missing_lifecycle_keys: Vec<String>,
        pub missing_lifecycle_keys_count: usize,
        pub unparented_frames: usize,
        pub lifecycle_events: usize,
        pub not_run_amount_count: usize,
        pub unknown_amount_count: usize,
        pub ok_amount_count: usize,
        pub revert_amount_count: usize,
        pub completeness_status: &'static str,
        pub incomplete_ranges_count: usize,
        pub total_gap_lost_records: i64,
    }

    pub struct JournalStreamParser {
        opts: StreamParserOptions,
        mode: ParserMode,
        now_ms: i64,
        policies_by_stream: HashMap<String, CoreNode>,
        buckets_order: Vec<String>,
        buckets: HashMap<String, RawBucket>,
        unparented_order: Vec<String>,
        unparented_by_key: HashMap<String, CoreNode>,
        lifecycle_order: Vec<String>,
        lifecycle_by_key: HashMap<String, Vec<CoreNode>>,
        keepalive_events: Vec<RecordedFrameKeepaliveEvent>,
        connectivity_events: Vec<RecordedStreamConnectivityEvent>,
        recording_gaps: Vec<RecordingGapRecord>,
        streams_seen: BTreeSet<String>,
        segment_files_read: Vec<String>,
        total_lines: usize,
        policy_lines: usize,
        parsed_frames: usize,
        lifecycle_lines: usize,
        keepalive_lines: usize,
        connectivity_lines: usize,
        gap_marker_lines: usize,
        malformed_lines: usize,
        truncated_tail_lines: usize,
        duplicate_frames_skipped: usize,
        skipped_out_of_filter: usize,
        truncated: bool,
        saw_v2_frame_envelope: bool,
        max_observed_segment_index: i64,
        close_marker: Option<RecorderCloseMarker>,
        last_line_was_malformed_gap_idx: Option<usize>,
        last_valid_key_in_segment: Option<JournalBusinessKey>,
        active_meta: FeedLineMeta,
        active_carry: Vec<u8>,
    }

    fn normalize_epoch(v: Option<&CoreNode>) -> i64 {
        v.and_then(CoreNode::as_safe_i64)
            .filter(|&n| n >= 0)
            .unwrap_or(1)
    }

    fn push_unique_str(vec: &mut Vec<String>, s: String) {
        if !vec.iter().any(|x| x == &s) {
            vec.push(s);
        }
    }

    fn collect_submission_ids(target: &mut Vec<String>, src: Option<&CoreNode>) {
        match src {
            Some(CoreNode::Str(s)) => {
                let t = js_trim(s);
                if !t.is_empty() {
                    push_unique_str(target, t.to_string());
                }
            }
            Some(CoreNode::Array(items)) => {
                for item in items {
                    if let Some(s) = item.as_str() {
                        let t = js_trim(s);
                        if !t.is_empty() {
                            push_unique_str(target, t.to_string());
                        }
                    }
                }
            }
            _ => {}
        }
    }

    fn parse_business_key_node(raw: Option<&CoreNode>) -> Option<JournalBusinessKey> {
        let obj = raw?;
        let _ = obj.as_object()?;
        let stream_name = obj.get("streamName")?.as_str()?.to_string();
        let seq = obj.get("seq")?.as_safe_i64()?;
        let run_id = obj
            .get("runId")
            .and_then(CoreNode::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let target_block = match obj.get("targetBlock") {
            Some(CoreNode::Null) => Some(None),
            Some(n) => n.as_f64().map(|v| Some(v as i64)),
            None => None,
        };
        Some(JournalBusinessKey {
            run_id,
            stream_name,
            connection_epoch: normalize_epoch(obj.get("connectionEpoch")),
            seq,
            target_block,
        })
    }

    pub fn business_key_to_node(k: &JournalBusinessKey) -> CoreNode {
        let mut entries = Vec::new();
        if let Some(r) = &k.run_id {
            entries.push(("runId".into(), CoreNode::Str(r.clone())));
        }
        entries.push(("streamName".into(), CoreNode::Str(k.stream_name.clone())));
        entries.push(("connectionEpoch".into(), CoreNode::Int(k.connection_epoch)));
        entries.push(("seq".into(), CoreNode::Int(k.seq)));
        if let Some(tb) = k.target_block {
            entries.push((
                "targetBlock".into(),
                tb.map(CoreNode::Int).unwrap_or(CoreNode::Null),
            ));
        }
        CoreNode::Object(entries)
    }

    pub fn gap_to_node(g: &RecordingGapRecord) -> CoreNode {
        let mut entries = vec![("reason".into(), CoreNode::Str(g.reason.as_str().into()))];
        if let Some(r) = &g.run_id {
            entries.push(("runId".into(), CoreNode::Str(r.clone())));
        }
        if let Some(s) = &g.stream_name {
            entries.push(("streamName".into(), CoreNode::Str(s.clone())));
        }
        if let Some(idx) = g.segment_index {
            entries.push(("segmentIndex".into(), CoreNode::Int(idx)));
        }
        if let Some(p) = &g.segment_path {
            entries.push(("segmentPath".into(), CoreNode::Str(p.clone())));
        }
        if let Some(fk) = &g.first_key {
            entries.push(("firstKey".into(), business_key_to_node(fk)));
        }
        if let Some(lk) = &g.last_key {
            entries.push(("lastKey".into(), business_key_to_node(lk)));
        }
        entries.push(("lostCount".into(), CoreNode::Int(g.lost_count)));
        entries.push(("timestampMs".into(), CoreNode::Int(g.timestamp_ms)));
        if let Some(em) = &g.error_message {
            entries.push(("errorMessage".into(), CoreNode::Str(em.clone())));
        }
        CoreNode::Object(entries)
    }

    pub fn facts_to_node(f: &RecordedEvaluationFacts) -> CoreNode {
        let r2 = CoreNode::Array(
            f.r2_quotes
                .iter()
                .map(|q| {
                    let mut e = vec![
                        ("edgeId".into(), CoreNode::Str(q.edge_id.clone())),
                        (
                            "source".into(),
                            CoreNode::Str(
                                match q.source {
                                    RecordedR2QuoteSource::Probed => "probed",
                                    RecordedR2QuoteSource::Cached => "cached",
                                    RecordedR2QuoteSource::Failed => "failed",
                                    RecordedR2QuoteSource::Deferred => "deferred",
                                    RecordedR2QuoteSource::Capped => "capped",
                                }
                                .into(),
                            ),
                        ),
                    ];
                    if let Some(v) = &q.amount_in {
                        e.push(("amountIn".into(), CoreNode::Str(v.clone())));
                    }
                    if let Some(v) = &q.amount_out {
                        e.push(("amountOut".into(), CoreNode::Str(v.clone())));
                    }
                    if let Some(v) = q.witnessed_slot_count {
                        e.push(("witnessedSlotCount".into(), CoreNode::UInt(v)));
                    }
                    if let Some(v) = q.unwitnessed_account_read {
                        e.push(("unwitnessedAccountRead".into(), CoreNode::Bool(v)));
                    }
                    if let Some(v) = &q.reason {
                        e.push(("reason".into(), CoreNode::Str(v.clone())));
                    }
                    CoreNode::Object(e)
                })
                .collect(),
        );
        let enum_cands = CoreNode::Array(
            f.enum_candidates
                .iter()
                .map(|c| {
                    let mut e = vec![
                        ("edgeIds".into(), str_vec_node(&c.edge_ids)),
                        ("hops".into(), CoreNode::UInt(c.hops)),
                        ("inBucketRank".into(), CoreNode::UInt(c.in_bucket_rank)),
                        ("mergedRank".into(), CoreNode::UInt(c.merged_rank)),
                        ("spreadBps".into(), CoreNode::Float(c.spread_bps)),
                        ("selected".into(), CoreNode::Bool(c.selected)),
                    ];
                    if let Some(fr) = &c.filter_reason {
                        e.push(("filterReason".into(), CoreNode::Str(fr.clone())));
                    }
                    CoreNode::Object(e)
                })
                .collect(),
        );
        let cycs = CoreNode::Array(
            f.cycle_executions
                .iter()
                .map(|cyc| {
                    let amts = CoreNode::Array(
                        cyc.amounts
                            .iter()
                            .map(|a| {
                                let mut ae = vec![
                                    ("amountInRaw".into(), CoreNode::Str(a.amount_in_raw.clone())),
                                    (
                                        "status".into(),
                                        CoreNode::Str(
                                            match a.status {
                                                RecordedAmountExecutionStatus::Ok => "ok",
                                                RecordedAmountExecutionStatus::Revert => "revert",
                                                RecordedAmountExecutionStatus::NotRun => "not_run",
                                                RecordedAmountExecutionStatus::Unknown => "unknown",
                                            }
                                            .into(),
                                        ),
                                    ),
                                ];
                                if let Some(v) = &a.gross_profit_weth {
                                    ae.push(("grossProfitWeth".into(), CoreNode::Str(v.clone())));
                                }
                                if let Some(v) = &a.gas_used {
                                    ae.push(("gasUsed".into(), CoreNode::Str(v.clone())));
                                }
                                if let Some(v) = &a.est_net_wei {
                                    ae.push(("estNetWei".into(), CoreNode::Str(v.clone())));
                                }
                                if let Some(p) = a.phase {
                                    ae.push((
                                        "phase".into(),
                                        CoreNode::Str(
                                            match p {
                                                RecordedAmountPhase::Coarse => "coarse",
                                                RecordedAmountPhase::Fine => "fine",
                                                RecordedAmountPhase::Whale => "whale",
                                            }
                                            .into(),
                                        ),
                                    ));
                                }
                                if let Some(r) = &a.reason {
                                    ae.push(("reason".into(), CoreNode::Str(r.clone())));
                                }
                                CoreNode::Object(ae)
                            })
                            .collect(),
                    );
                    let mut ce = vec![
                        ("cycleIndex".into(), CoreNode::UInt(cyc.cycle_index)),
                        ("routeId".into(), CoreNode::Str(cyc.route_id.clone())),
                        ("edgeIds".into(), str_vec_node(&cyc.edge_ids)),
                        ("flashToken".into(), CoreNode::Str(cyc.flash_token.clone())),
                        (
                            "profitToken".into(),
                            CoreNode::Str(cyc.profit_token.clone()),
                        ),
                        (
                            "mode".into(),
                            CoreNode::Str(
                                match cyc.mode {
                                    RecordedCycleMode::Parametric => "parametric",
                                    RecordedCycleMode::NonParametricFallback => {
                                        "non_parametric_fallback"
                                    }
                                    RecordedCycleMode::DirectBatch => "direct_batch",
                                    RecordedCycleMode::NotRun => "not_run",
                                }
                                .into(),
                            ),
                        ),
                    ];
                    if let Some(fgc) = cyc.funding_group_count {
                        ce.push(("fundingGroupCount".into(), CoreNode::UInt(fgc)));
                    }
                    ce.push(("amounts".into(), amts));
                    CoreNode::Object(ce)
                })
                .collect(),
        );
        let mut top = vec![("r2Quotes".into(), r2)];
        if let Some(et) = &f.enum_table {
            top.push((
                "enumTable".into(),
                CoreNode::Array(
                    et.iter()
                        .map(|edge| {
                            let mut ee = vec![
                                ("edgeId".into(), CoreNode::Str(edge.edge_id.clone())),
                                (
                                    "role".into(),
                                    CoreNode::Str(
                                        match edge.role {
                                            RecordedEnumTableRole::Active => "active",
                                            RecordedEnumTableRole::Passive => "passive",
                                        }
                                        .into(),
                                    ),
                                ),
                                (
                                    "status".into(),
                                    CoreNode::Str(
                                        match edge.status {
                                            RecordedEnumTableStatus::Admitted => "admitted",
                                            RecordedEnumTableStatus::DroppedDisabled => {
                                                "dropped_disabled"
                                            }
                                            RecordedEnumTableStatus::DroppedNoSlot => {
                                                "dropped_no_slot"
                                            }
                                            RecordedEnumTableStatus::DroppedUnvalued => {
                                                "dropped_unvalued"
                                            }
                                            RecordedEnumTableStatus::DroppedConflictActive => {
                                                "dropped_conflict_active"
                                            }
                                            RecordedEnumTableStatus::DroppedZeroQuote => {
                                                "dropped_zero_quote"
                                            }
                                        }
                                        .into(),
                                    ),
                                ),
                            ];
                            if let Some(imp) = edge.improved {
                                ee.push(("improved".into(), CoreNode::Bool(imp)));
                            }
                            CoreNode::Object(ee)
                        })
                        .collect(),
                ),
            ));
        }
        top.push(("enumCandidates".into(), enum_cands));
        top.push(("cycleExecutions".into(), cycs));
        if let Some(c) = &f.compilation {
            top.push((
                "compilation".into(),
                CoreNode::Object(vec![
                    ("actualCompiles".into(), CoreNode::UInt(c.actual_compiles)),
                    ("templateReuses".into(), CoreNode::UInt(c.template_reuses)),
                    ("batchFallbacks".into(), CoreNode::UInt(c.batch_fallbacks)),
                    (
                        "perCycleFallbacks".into(),
                        CoreNode::UInt(c.per_cycle_fallbacks),
                    ),
                ]),
            ));
        }
        if let Some(sh) = &f.self_heal {
            let mut she = Vec::new();
            if !sh.triggered_edges.is_empty() {
                she.push(("triggeredEdges".into(), str_vec_node(&sh.triggered_edges)));
            }
            if !sh.missing_probe_edges.is_empty() {
                she.push((
                    "missingProbeEdges".into(),
                    str_vec_node(&sh.missing_probe_edges),
                ));
            }
            if let Some(fc) = sh.force_refresh_count {
                she.push(("forceRefreshCount".into(), CoreNode::UInt(fc)));
            }
            if let Some(ep) = sh.epoch {
                she.push(("epoch".into(), CoreNode::UInt(ep)));
            }
            top.push(("selfHeal".into(), CoreNode::Object(she)));
        }
        CoreNode::Object(top)
    }

    impl JournalStreamParser {
        pub fn new(opts: StreamParserOptions, now_ms: i64) -> Self {
            let mode = opts.mode.unwrap_or(ParserMode::WaveCStrict);
            Self {
                opts,
                mode,
                now_ms,
                policies_by_stream: HashMap::new(),
                buckets_order: Vec::new(),
                buckets: HashMap::new(),
                unparented_order: Vec::new(),
                unparented_by_key: HashMap::new(),
                lifecycle_order: Vec::new(),
                lifecycle_by_key: HashMap::new(),
                keepalive_events: Vec::new(),
                connectivity_events: Vec::new(),
                recording_gaps: Vec::new(),
                streams_seen: BTreeSet::new(),
                segment_files_read: Vec::new(),
                total_lines: 0,
                policy_lines: 0,
                parsed_frames: 0,
                lifecycle_lines: 0,
                keepalive_lines: 0,
                connectivity_lines: 0,
                gap_marker_lines: 0,
                malformed_lines: 0,
                truncated_tail_lines: 0,
                duplicate_frames_skipped: 0,
                skipped_out_of_filter: 0,
                truncated: false,
                saw_v2_frame_envelope: false,
                max_observed_segment_index: -1,
                close_marker: None,
                last_line_was_malformed_gap_idx: None,
                last_valid_key_in_segment: None,
                active_meta: FeedLineMeta::default(),
                active_carry: Vec::new(),
            }
        }

        pub fn check_segment_continuity(&mut self, segments: &[(i64, Option<String>)]) {
            if segments.is_empty() {
                return;
            }
            let mut sorted = segments.to_vec();
            sorted.sort_by_key(|(idx, _)| *idx);
            let mut expected = 0i64;
            for (seg_idx, seg_path) in sorted {
                if seg_idx > expected {
                    for missing_idx in expected..seg_idx {
                        self.recording_gaps.push(RecordingGapRecord {
                            reason: RecordingGapReason::MissingSegment,
                            run_id: None,
                            stream_name: None,
                            segment_index: Some(missing_idx),
                            segment_path: seg_path.clone().filter(|p| !p.is_empty()),
                            first_key: None,
                            last_key: None,
                            lost_count: 1,
                            timestamp_ms: self.now_ms,
                            error_message: Some(format!(
                                "missing rotated segment index {missing_idx} before segment {seg_idx}"
                            )),
                        });
                    }
                }
                if seg_idx > self.max_observed_segment_index {
                    self.max_observed_segment_index = seg_idx;
                }
                expected = expected.max(seg_idx + 1);
            }
        }

        pub fn begin_segment(&mut self, segment_path: Option<String>, segment_index: Option<i64>) {
            let non_empty_path = segment_path.filter(|p| !p.is_empty());
            if let Some(p) = &non_empty_path {
                self.segment_files_read.push(p.clone());
            }
            if let Some(idx) = segment_index.filter(|&x| x > self.max_observed_segment_index) {
                self.max_observed_segment_index = idx;
            }
            self.active_meta = FeedLineMeta {
                segment_path: non_empty_path,
                segment_index,
                is_last_line_of_segment: false,
            };
            self.active_carry.clear();
            self.last_line_was_malformed_gap_idx = None;
            self.last_valid_key_in_segment = None;
        }

        pub fn feed_bytes_chunk(&mut self, chunk: &[u8]) {
            if chunk.is_empty() {
                return;
            }
            let mut pos = 0usize;
            while pos < chunk.len() {
                if let Some(rel) = chunk[pos..].iter().position(|&b| b == 0x0a) {
                    let nl = pos + rel;
                    let line_str = if self.active_carry.is_empty() {
                        String::from_utf8_lossy(&chunk[pos..nl]).into_owned()
                    } else {
                        self.active_carry.extend_from_slice(&chunk[pos..nl]);
                        let s = String::from_utf8_lossy(&self.active_carry).into_owned();
                        self.active_carry.clear();
                        s
                    };
                    let meta = FeedLineMeta {
                        segment_path: self.active_meta.segment_path.clone(),
                        segment_index: self.active_meta.segment_index,
                        is_last_line_of_segment: false,
                    };
                    self.feed_line(&line_str, &meta);
                    pos = nl + 1;
                } else {
                    self.active_carry.extend_from_slice(&chunk[pos..]);
                    break;
                }
            }
        }

        pub fn end_segment(&mut self, truncated_by_read_limit: bool) {
            if truncated_by_read_limit {
                self.truncated = true;
                self.truncated_tail_lines += 1;
                let meta = self.active_meta.clone();
                self.record_parse_gap(
                    RecordingGapReason::TruncatedTail,
                    &meta,
                    Some("read_max_bytes_limit_reached".to_string()),
                );
            } else if !self.active_carry.is_empty() {
                let tail = String::from_utf8_lossy(&self.active_carry).into_owned();
                let meta = FeedLineMeta {
                    segment_path: self.active_meta.segment_path.clone(),
                    segment_index: self.active_meta.segment_index,
                    is_last_line_of_segment: true,
                };
                self.feed_line(&tail, &meta);
            }
            self.active_carry.clear();
            let meta = self.active_meta.clone();
            self.finish_segment(&meta);
        }

        pub fn feed_string(&mut self, raw: &str, segment_path: Option<String>, segment_index: i64) {
            if segment_index > self.max_observed_segment_index {
                self.max_observed_segment_index = segment_index;
            }
            let non_empty_path = segment_path.filter(|p| !p.is_empty());
            let mut start = 0usize;
            while start < raw.len() {
                if let Some(rel) = raw[start..].find('\n') {
                    let nl = start + rel;
                    let meta = FeedLineMeta {
                        segment_path: non_empty_path.clone(),
                        segment_index: Some(segment_index),
                        is_last_line_of_segment: false,
                    };
                    self.feed_line(&raw[start..nl], &meta);
                    start = nl + 1;
                } else {
                    let meta = FeedLineMeta {
                        segment_path: non_empty_path.clone(),
                        segment_index: Some(segment_index),
                        is_last_line_of_segment: true,
                    };
                    self.feed_line(&raw[start..], &meta);
                    break;
                }
            }
            let meta = FeedLineMeta {
                segment_path: non_empty_path,
                segment_index: Some(segment_index),
                is_last_line_of_segment: false,
            };
            self.finish_segment(&meta);
        }

        pub fn finish_segment(&mut self, meta: &FeedLineMeta) {
            if let Some(g) = self
                .last_line_was_malformed_gap_idx
                .and_then(|idx| self.recording_gaps.get_mut(idx))
                .filter(|g| g.reason == RecordingGapReason::MalformedRecord)
            {
                g.reason = RecordingGapReason::TruncatedTail;
                if g.segment_path.is_none() {
                    g.segment_path = meta.segment_path.clone();
                }
                if g.segment_index.is_none() {
                    g.segment_index = meta.segment_index;
                }
                self.truncated_tail_lines += 1;
            }
            self.last_line_was_malformed_gap_idx = None;
            self.last_valid_key_in_segment = None;
        }

        fn matches_block_filter(&self, target_block: i64) -> bool {
            if self
                .opts
                .target_blocks
                .as_ref()
                .is_some_and(|set| !set.contains(&target_block))
            {
                return false;
            }
            let tb = target_block as f64;
            if self.opts.from_block.is_some_and(|from| tb < from) {
                return false;
            }
            if self.opts.to_block.is_some_and(|to| tb > to) {
                return false;
            }
            true
        }

        fn record_parse_gap(
            &mut self,
            reason: RecordingGapReason,
            meta: &FeedLineMeta,
            error_message: Option<String>,
        ) -> usize {
            self.recording_gaps.push(RecordingGapRecord {
                reason,
                run_id: None,
                stream_name: None,
                segment_index: meta.segment_index,
                segment_path: meta.segment_path.clone().filter(|p| !p.is_empty()),
                first_key: self.last_valid_key_in_segment.clone(),
                last_key: None,
                lost_count: 1,
                timestamp_ms: self.now_ms,
                error_message: error_message.filter(|s| !s.is_empty()),
            });
            self.recording_gaps.len() - 1
        }

        fn get_or_create_bucket(
            &mut self,
            target_block: i64,
            parent_block: i64,
            hash_lower: &str,
            stream_name: &str,
            parent_timestamp_sec: Option<i64>,
            initial_received_at_ms: f64,
        ) -> &mut RawBucket {
            let key = format!("{target_block}|{stream_name}|{hash_lower}");
            if !self.buckets.contains_key(&key) {
                self.buckets_order.push(key.clone());
            }
            self.buckets.entry(key).or_insert_with(|| RawBucket {
                target_block,
                parent_block,
                parent_block_hash: hash_lower.to_string(),
                parent_timestamp_sec,
                stream_name: stream_name.to_string(),
                frames_order: Vec::new(),
                frames_by_key: HashMap::new(),
                pending_marks_by_key: HashMap::new(),
                max_received_at_ms: initial_received_at_ms,
            })
        }

        pub fn feed_line(&mut self, raw_line: &str, meta: &FeedLineMeta) {
            let line = js_trim(raw_line);
            if line.is_empty() {
                return;
            }
            self.total_lines += 1;
            self.last_line_was_malformed_gap_idx = None;

            let parsed: CoreNode = match serde_json::from_str(line) {
                Ok(v) => v,
                Err(_) => {
                    self.malformed_lines += 1;
                    let is_tail = meta.is_last_line_of_segment;
                    if is_tail {
                        self.truncated_tail_lines += 1;
                    }
                    let idx = self.record_parse_gap(
                        if is_tail {
                            RecordingGapReason::TruncatedTail
                        } else {
                            RecordingGapReason::MalformedRecord
                        },
                        meta,
                        Some("json_parse_error".to_string()),
                    );
                    self.last_line_was_malformed_gap_idx = Some(idx);
                    return;
                }
            };
            if parsed.as_object().is_none() {
                self.malformed_lines += 1;
                let is_tail = meta.is_last_line_of_segment;
                if is_tail {
                    self.truncated_tail_lines += 1;
                }
                let idx = self.record_parse_gap(
                    if is_tail {
                        RecordingGapReason::TruncatedTail
                    } else {
                        RecordingGapReason::MalformedRecord
                    },
                    meta,
                    Some("non_object_jsonl_line".to_string()),
                );
                self.last_line_was_malformed_gap_idx = Some(idx);
                return;
            }
            let run_id = parsed
                .get("runId")
                .and_then(CoreNode::as_str)
                .map(js_trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let rec_type = parsed.get("type").and_then(CoreNode::as_str);

            if rec_type == Some("policy") {
                let s_name = parsed
                    .get("streamName")
                    .and_then(CoreNode::as_str)
                    .map(js_trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("bombora")
                    .to_string();
                if let Some(pol) = parsed.get("policy").filter(|p| p.as_object().is_some()) {
                    self.policies_by_stream.insert(s_name, pol.clone());
                    self.policy_lines += 1;
                } else {
                    self.malformed_lines += 1;
                    let idx = self.record_parse_gap(
                        RecordingGapReason::MalformedRecord,
                        meta,
                        Some("invalid_policy_record".to_string()),
                    );
                    self.last_line_was_malformed_gap_idx = Some(idx);
                }
                return;
            }

            if rec_type == Some("recorder_close") {
                let get_nonneg = |k: &str| {
                    parsed
                        .get(k)
                        .and_then(CoreNode::as_safe_i64)
                        .filter(|&n| n >= 0)
                        .unwrap_or(0)
                };
                self.close_marker = Some(RecorderCloseMarker {
                    run_id,
                    final_segment_index: get_nonneg("finalSegmentIndex"),
                    recorded_frames: get_nonneg("recordedFrames"),
                    recorded_unparented_frames: get_nonneg("recordedUnparentedFrames"),
                    recorded_submitted_frames: get_nonneg("recordedSubmittedFrames"),
                    recorded_submitted_marks: get_nonneg("recordedSubmittedMarks"),
                    recorded_lifecycle_events: get_nonneg("recordedLifecycleEvents"),
                    write_errors: get_nonneg("writeErrors"),
                    queue_dropped: get_nonneg("queueDropped"),
                    clean: parsed.get("clean").and_then(CoreNode::as_bool) == Some(true),
                    closed_at_ms: parsed
                        .get("closedAtMs")
                        .and_then(CoreNode::as_f64)
                        .filter(|v| v.is_finite())
                        .map(|v| v as i64),
                });
                return;
            }

            if rec_type == Some("recording_gap")
                || (self.mode == ParserMode::WaveCStrict && rec_type == Some("correlation_gap"))
            {
                let default_reason = if rec_type == Some("correlation_gap") {
                    RecordingGapReason::MissingCorrelationEpoch
                } else {
                    RecordingGapReason::WriteError
                };
                let reason = parsed
                    .get("reason")
                    .and_then(CoreNode::as_str)
                    .and_then(RecordingGapReason::parse_str)
                    .unwrap_or(default_reason);
                let lost_count = parsed
                    .get("lostCount")
                    .and_then(CoreNode::as_f64)
                    .filter(|v| v.is_finite() && *v >= 0.0)
                    .map(|v| v.trunc() as i64)
                    .unwrap_or(1);
                self.recording_gaps.push(RecordingGapRecord {
                    reason,
                    run_id,
                    stream_name: parsed
                        .get("streamName")
                        .and_then(CoreNode::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string),
                    segment_index: parsed
                        .get("segmentIndex")
                        .and_then(CoreNode::as_safe_i64)
                        .or(meta.segment_index),
                    segment_path: parsed
                        .get("segmentPath")
                        .and_then(CoreNode::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .or_else(|| meta.segment_path.clone()),
                    first_key: parse_business_key_node(parsed.get("firstKey")),
                    last_key: parse_business_key_node(parsed.get("lastKey")),
                    lost_count,
                    timestamp_ms: parsed
                        .get("timestampMs")
                        .and_then(CoreNode::as_f64)
                        .filter(|v| v.is_finite())
                        .map(|v| v as i64)
                        .unwrap_or(0),
                    error_message: parsed
                        .get("errorMessage")
                        .and_then(CoreNode::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string),
                });
                self.gap_marker_lines += 1;
                return;
            }

            if self.mode == ParserMode::WaveCStrict && rec_type == Some("stream_connectivity") {
                let s_name = parsed
                    .get("streamName")
                    .and_then(CoreNode::as_str)
                    .map(js_trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let connected = parsed.get("connected").and_then(CoreNode::as_bool);
                let recv = parsed
                    .get("receivedAtMs")
                    .or_else(|| parsed.get("timestampMs"))
                    .and_then(CoreNode::as_f64)
                    .filter(|v| v.is_finite());
                let (Some(stream_name), Some(connected), Some(recv_ms)) = (s_name, connected, recv)
                else {
                    self.malformed_lines += 1;
                    let idx = self.record_parse_gap(
                        RecordingGapReason::MalformedRecord,
                        meta,
                        Some("invalid_stream_connectivity_record".to_string()),
                    );
                    self.last_line_was_malformed_gap_idx = Some(idx);
                    return;
                };
                let target_block = match parsed.get("targetBlock") {
                    Some(CoreNode::Null) => Some(None),
                    Some(n) => n.as_safe_i64().map(Some),
                    None => None,
                };
                if target_block
                    .flatten()
                    .is_some_and(|tb| !self.matches_block_filter(tb))
                {
                    self.skipped_out_of_filter += 1;
                    return;
                }
                let parent_block = match parsed.get("parentBlock") {
                    Some(CoreNode::Null) => Some(None),
                    Some(n) => n.as_safe_i64().map(Some),
                    None => None,
                };
                let parent_block_hash = match parsed.get("parentBlockHash") {
                    Some(CoreNode::Null) => Some(None),
                    Some(CoreNode::Str(s)) => Some(Some(s.to_ascii_lowercase())),
                    _ => None,
                };
                self.streams_seen.insert(stream_name.clone());
                self.connectivity_events
                    .push(RecordedStreamConnectivityEvent {
                        run_id,
                        stream_name,
                        connection_epoch: normalize_epoch(parsed.get("connectionEpoch")),
                        connected,
                        reason: parsed
                            .get("reason")
                            .and_then(CoreNode::as_str)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string),
                        received_at_ms: recv_ms as i64,
                        target_block,
                        parent_block,
                        parent_block_hash,
                    });
                self.connectivity_lines += 1;
                return;
            }

            if self.mode == ParserMode::WaveCStrict && rec_type == Some("frame_keepalive") {
                let s_name = parsed
                    .get("streamName")
                    .and_then(CoreNode::as_str)
                    .map(js_trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let recv = parsed
                    .get("receivedAtMs")
                    .and_then(CoreNode::as_f64)
                    .filter(|v| v.is_finite());
                let exp = parsed
                    .get("earliestExpiresAtMs")
                    .and_then(CoreNode::as_f64)
                    .filter(|v| v.is_finite());
                let seq_raw = parsed.get("seq");
                let seq_bad =
                    seq_raw.is_some() && seq_raw.and_then(CoreNode::as_safe_i64).is_none();
                let (Some(stream_name), Some(recv_ms), Some(exp_ms)) = (s_name, recv, exp) else {
                    self.malformed_lines += 1;
                    let idx = self.record_parse_gap(
                        RecordingGapReason::MalformedRecord,
                        meta,
                        Some("invalid_frame_keepalive_record".to_string()),
                    );
                    self.last_line_was_malformed_gap_idx = Some(idx);
                    return;
                };
                if seq_bad {
                    self.malformed_lines += 1;
                    let idx = self.record_parse_gap(
                        RecordingGapReason::MalformedRecord,
                        meta,
                        Some("invalid_frame_keepalive_record".to_string()),
                    );
                    self.last_line_was_malformed_gap_idx = Some(idx);
                    return;
                }
                let target_block = match parsed.get("targetBlock") {
                    Some(CoreNode::Null) => Some(None),
                    Some(n) => n.as_safe_i64().map(Some),
                    None => None,
                };
                if target_block
                    .flatten()
                    .is_some_and(|tb| !self.matches_block_filter(tb))
                {
                    self.skipped_out_of_filter += 1;
                    return;
                }
                let venue_input_digests = parsed
                    .get("venueInputDigests")
                    .and_then(CoreNode::as_object)
                    .map(|entries| {
                        entries
                            .iter()
                            .filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string())))
                            .collect()
                    });
                let venue_expires_at_ms = parsed
                    .get("venueExpiresAtMs")
                    .and_then(CoreNode::as_object)
                    .map(|entries| {
                        entries
                            .iter()
                            .filter_map(|(k, v)| {
                                v.as_f64()
                                    .filter(|n| n.is_finite())
                                    .map(|n| (k.clone(), n as i64))
                            })
                            .collect()
                    });
                self.streams_seen.insert(stream_name.clone());
                self.keepalive_events.push(RecordedFrameKeepaliveEvent {
                    run_id,
                    stream_name,
                    connection_epoch: normalize_epoch(parsed.get("connectionEpoch")),
                    seq: seq_raw.and_then(CoreNode::as_safe_i64),
                    received_at_ms: recv_ms as i64,
                    earliest_expires_at_ms: exp_ms as i64,
                    target_block,
                    parent_block: match parsed.get("parentBlock") {
                        Some(CoreNode::Null) => Some(None),
                        Some(n) => n.as_safe_i64().map(Some),
                        None => None,
                    },
                    parent_block_hash: match parsed.get("parentBlockHash") {
                        Some(CoreNode::Null) => Some(None),
                        Some(CoreNode::Str(s)) => Some(Some(s.to_ascii_lowercase())),
                        _ => None,
                    },
                    state_diff_digest: parsed
                        .get("stateDiffDigest")
                        .and_then(CoreNode::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string),
                    venue_input_digests,
                    venue_expires_at_ms,
                });
                self.keepalive_lines += 1;
                return;
            }

            if self.mode == ParserMode::WaveCStrict && rec_type == Some("dynamic_rfq_executions") {
                self.malformed_lines += 1;
                let idx = self.record_parse_gap(
                    RecordingGapReason::MalformedRecord,
                    meta,
                    Some("unsupported_record_type:dynamic_rfq_executions".to_string()),
                );
                self.last_line_was_malformed_gap_idx = Some(idx);
                return;
            }

            if rec_type == Some("frame_lifecycle") {
                let stream_name = parsed
                    .get("streamName")
                    .and_then(CoreNode::as_str)
                    .map(js_trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("bombora")
                    .to_string();
                let seq = parsed.get("seq").and_then(CoreNode::as_safe_i64);
                let lc_out = parsed
                    .get("lifecycleOutcome")
                    .and_then(CoreNode::as_str)
                    .filter(|s| !s.is_empty());
                let (Some(seq), Some(lifecycle_outcome)) = (seq, lc_out) else {
                    self.malformed_lines += 1;
                    let idx = self.record_parse_gap(
                        RecordingGapReason::MalformedRecord,
                        meta,
                        Some("invalid_frame_lifecycle_record".to_string()),
                    );
                    self.last_line_was_malformed_gap_idx = Some(idx);
                    return;
                };
                let target_block = match parsed.get("targetBlock") {
                    Some(CoreNode::Null) => Some(None),
                    Some(n) => n.as_safe_i64().map(Some),
                    None => None,
                };
                if target_block
                    .flatten()
                    .is_some_and(|tb| !self.matches_block_filter(tb))
                {
                    self.skipped_out_of_filter += 1;
                    return;
                }
                let connection_epoch = normalize_epoch(parsed.get("connectionEpoch"));
                let biz_key = format!("{stream_name}|{connection_epoch}|{seq}");
                let include_sh = self.mode == ParserMode::WaveCStrict;
                let rec_facts =
                    serialize_recording_facts_core(parsed.get("recordingFacts"), None, include_sh);
                let mut ev_fields: Vec<(String, CoreNode)> = Vec::new();
                if let Some(r) = &run_id {
                    ev_fields.push(("runId".into(), CoreNode::Str(r.clone())));
                }
                ev_fields.push(("streamName".into(), CoreNode::Str(stream_name.clone())));
                ev_fields.push(("connectionEpoch".into(), CoreNode::Int(connection_epoch)));
                ev_fields.push(("seq".into(), CoreNode::Int(seq)));
                if let Some(tb) = target_block {
                    ev_fields.push((
                        "targetBlock".into(),
                        tb.map(CoreNode::Int).unwrap_or(CoreNode::Null),
                    ));
                }
                match parsed.get("parentBlock") {
                    Some(CoreNode::Null) => ev_fields.push(("parentBlock".into(), CoreNode::Null)),
                    Some(n) if n.as_f64().is_some() => {
                        ev_fields.push(("parentBlock".into(), n.clone()))
                    }
                    _ => {}
                }
                match parsed.get("parentBlockHash") {
                    Some(CoreNode::Str(s)) => {
                        ev_fields.push(("parentBlockHash".into(), CoreNode::Str(s.to_lowercase())))
                    }
                    Some(CoreNode::Null) => {
                        ev_fields.push(("parentBlockHash".into(), CoreNode::Null))
                    }
                    _ => {}
                }
                ev_fields.push((
                    "lifecycleOutcome".into(),
                    CoreNode::Str(lifecycle_outcome.to_string()),
                ));
                for k in ["recordedAtMs", "receivedAtMs"] {
                    if let Some(n) = parsed.get(k).filter(|v| v.as_f64().is_some()) {
                        ev_fields.push((k.into(), n.clone()));
                    }
                }
                for k in ["reason", "evalOutcome"] {
                    if let Some(s) = parsed.get(k).and_then(CoreNode::as_str) {
                        ev_fields.push((k.into(), CoreNode::Str(s.to_string())));
                    }
                }
                for k in ["evalMs", "preemptedBySeq", "coalescedBySeq"] {
                    if let Some(n) = parsed.get(k).filter(|v| v.as_f64().is_some()) {
                        ev_fields.push((k.into(), n.clone()));
                    }
                }
                for k in ["submissionId", "signalId"] {
                    if let Some(s) = parsed.get(k).and_then(CoreNode::as_str) {
                        ev_fields.push((k.into(), CoreNode::Str(s.to_string())));
                    }
                }
                if let Some(n) = parsed.get("wave").filter(|v| v.as_f64().is_some()) {
                    ev_fields.push(("wave".into(), n.clone()));
                }
                match parsed.get("revision") {
                    Some(CoreNode::Null) => ev_fields.push(("revision".into(), CoreNode::Null)),
                    Some(n) if n.as_f64().is_some() => {
                        ev_fields.push(("revision".into(), n.clone()))
                    }
                    _ => {}
                }
                if let Some(s) = parsed.get("disposition").and_then(CoreNode::as_str) {
                    ev_fields.push(("disposition".into(), CoreNode::Str(s.to_string())));
                }
                if let Some(ww) = parsed.get("winningWave").filter(|ww| {
                    matches!(
                        ww,
                        CoreNode::Null | CoreNode::Object(_) | CoreNode::Array(_)
                    )
                }) {
                    ev_fields.push(("winningWave".into(), ww.clone()));
                }
                for k in ["r2WitnessFunnel", "enumBreakdown"] {
                    if let Some(obj) = parsed.get(k).filter(|v| v.as_object().is_some()) {
                        ev_fields.push((k.into(), obj.clone()));
                    }
                }
                if let Some(rf) = rec_facts {
                    ev_fields.push(("recordingFacts".into(), facts_to_node(&rf)));
                }
                if let Some(br) = parsed
                    .get("builderResponse")
                    .filter(|v| v.as_object().is_some())
                {
                    ev_fields.push(("builderResponse".into(), br.clone()));
                }
                if !self.lifecycle_by_key.contains_key(&biz_key) {
                    self.lifecycle_order.push(biz_key.clone());
                }
                self.lifecycle_by_key
                    .entry(biz_key)
                    .or_default()
                    .push(CoreNode::Object(ev_fields));
                self.lifecycle_lines += 1;
                self.streams_seen.insert(stream_name.clone());
                self.last_valid_key_in_segment = Some(JournalBusinessKey {
                    run_id,
                    stream_name,
                    connection_epoch,
                    seq,
                    target_block,
                });
                return;
            }

            if rec_type == Some("frame_submitted_mark") {
                let tb = parsed.get("targetBlock").and_then(CoreNode::as_safe_i64);
                let pb = parsed.get("parentBlock").and_then(CoreNode::as_safe_i64);
                let pbh = parsed
                    .get("parentBlockHash")
                    .and_then(CoreNode::as_str)
                    .filter(|s| is_full_hash_64(s));
                let seq = parsed.get("seq").and_then(CoreNode::as_safe_i64);
                let (Some(target_block), Some(parent_block), Some(parent_hash), Some(seq)) =
                    (tb, pb, pbh, seq)
                else {
                    self.malformed_lines += 1;
                    let idx = self.record_parse_gap(
                        RecordingGapReason::MalformedRecord,
                        meta,
                        Some("invalid_frame_submitted_mark".to_string()),
                    );
                    self.last_line_was_malformed_gap_idx = Some(idx);
                    return;
                };
                if target_block < 1 || parent_block != target_block - 1 {
                    self.malformed_lines += 1;
                    let idx = self.record_parse_gap(
                        RecordingGapReason::MalformedRecord,
                        meta,
                        Some("invalid_frame_submitted_mark".to_string()),
                    );
                    self.last_line_was_malformed_gap_idx = Some(idx);
                    return;
                }
                if !self.matches_block_filter(target_block) {
                    self.skipped_out_of_filter += 1;
                    return;
                }
                let stream_name = parsed
                    .get("streamName")
                    .and_then(CoreNode::as_str)
                    .map(js_trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("bombora")
                    .to_string();
                let has_explicit_epoch = parsed
                    .get("connectionEpoch")
                    .and_then(CoreNode::as_safe_i64)
                    .is_some();
                let connection_epoch = normalize_epoch(parsed.get("connectionEpoch"));
                let frame_key = format!("{connection_epoch}|{seq}");
                let hash_lower = parent_hash.to_ascii_lowercase();
                let bucket = self.get_or_create_bucket(
                    target_block,
                    parent_block,
                    &hash_lower,
                    &stream_name,
                    None,
                    f64::NEG_INFINITY,
                );
                let target_key = if bucket.frames_by_key.contains_key(&frame_key) {
                    Some(frame_key.clone())
                } else if !has_explicit_epoch {
                    bucket
                        .frames_order
                        .iter()
                        .find(|k| bucket.frames_by_key.get(*k).is_some_and(|e| e.seq == seq))
                        .cloned()
                } else {
                    None
                };
                if let Some(tk) = target_key {
                    if let Some(entry) = bucket.frames_by_key.get_mut(&tk) {
                        entry.submitted = true;
                        collect_submission_ids(
                            &mut entry.submission_ids,
                            parsed.get("submissionId"),
                        );
                        collect_submission_ids(
                            &mut entry.submission_ids,
                            parsed.get("submissionIds"),
                        );
                    }
                } else {
                    let pending = bucket.pending_marks_by_key.entry(frame_key).or_default();
                    collect_submission_ids(pending, parsed.get("submissionId"));
                    collect_submission_ids(pending, parsed.get("submissionIds"));
                }
                self.streams_seen.insert(stream_name.clone());
                self.last_valid_key_in_segment = Some(JournalBusinessKey {
                    run_id,
                    stream_name,
                    connection_epoch,
                    seq,
                    target_block: Some(Some(target_block)),
                });
                return;
            }

            // Frame record (parented or unparented)
            let frame_obj = if rec_type == Some("frame") {
                parsed
                    .get("frame")
                    .filter(|f| f.as_object().is_some())
                    .unwrap_or(&parsed)
            } else {
                &parsed
            };
            if rec_type == Some("frame")
                && parsed
                    .get("connectionEpoch")
                    .and_then(CoreNode::as_f64)
                    .is_some()
                && parsed.get("seq").and_then(CoreNode::as_f64).is_some()
            {
                self.saw_v2_frame_envelope = true;
            }
            if self.mode == ParserMode::WaveCStrict
                && frame_obj
                    .get("mergedStateDiff")
                    .is_some_and(|msd| validate_merged_state_diff_strict(msd).is_err())
            {
                self.malformed_lines += 1;
                let is_tail = meta.is_last_line_of_segment;
                if is_tail {
                    self.truncated_tail_lines += 1;
                }
                let idx = self.record_parse_gap(
                    if is_tail {
                        RecordingGapReason::TruncatedTail
                    } else {
                        RecordingGapReason::MalformedRecord
                    },
                    meta,
                    Some("invalid_merged_state_diff".to_string()),
                );
                self.last_line_was_malformed_gap_idx = Some(idx);
                return;
            }
            let stream_name = parsed
                .get("streamName")
                .and_then(CoreNode::as_str)
                .map(js_trim)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    frame_obj
                        .get("streamName")
                        .and_then(CoreNode::as_str)
                        .map(js_trim)
                        .filter(|s| !s.is_empty())
                })
                .unwrap_or("bombora")
                .to_string();
            let connection_epoch = normalize_epoch(
                parsed
                    .get("connectionEpoch")
                    .or_else(|| frame_obj.get("connectionEpoch")),
            );
            let seq = frame_obj
                .get("seq")
                .or_else(|| parsed.get("seq"))
                .and_then(CoreNode::as_safe_i64);
            let received_at_ms = frame_obj
                .get("receivedAtMs")
                .and_then(CoreNode::as_f64)
                .filter(|v| v.is_finite());
            let earliest_exp = frame_obj
                .get("earliestExpiresAtMs")
                .and_then(CoreNode::as_f64)
                .filter(|v| v.is_finite());
            let target_block = frame_obj.get("targetBlock").and_then(CoreNode::as_safe_i64);
            let unparented_reason = parsed
                .get("unparentedReason")
                .and_then(CoreNode::as_str)
                .map(js_trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);

            if let (Some(up_reason), Some(seq), Some(_recv)) =
                (&unparented_reason, seq, received_at_ms)
            {
                if target_block.is_some_and(|tb| !self.matches_block_filter(tb)) {
                    self.skipped_out_of_filter += 1;
                    return;
                }
                let key = format!("{stream_name}|{connection_epoch}|{seq}");
                if !self.unparented_by_key.contains_key(&key) {
                    let mut inner_clone = frame_obj.clone();
                    if let Some(r) = &run_id {
                        inner_clone.set_field("runId", CoreNode::Str(r.clone()));
                    }
                    inner_clone.set_field("connectionEpoch", CoreNode::Int(connection_epoch));
                    inner_clone.set_field("unparentedReason", CoreNode::Str(up_reason.clone()));
                    let mut up_fields = Vec::new();
                    if let Some(r) = &run_id {
                        up_fields.push(("runId".into(), CoreNode::Str(r.clone())));
                    }
                    up_fields.push(("streamName".into(), CoreNode::Str(stream_name.clone())));
                    up_fields.push(("connectionEpoch".into(), CoreNode::Int(connection_epoch)));
                    up_fields.push(("seq".into(), CoreNode::Int(seq)));
                    up_fields.push((
                        "targetBlock".into(),
                        target_block.map(CoreNode::Int).unwrap_or(CoreNode::Null),
                    ));
                    up_fields.push(("parentBlock".into(), CoreNode::Null));
                    up_fields.push(("parentBlockHash".into(), CoreNode::Null));
                    if let Some(ohb) = parsed
                        .get("observedHeadBlock")
                        .filter(|v| v.as_f64().is_some())
                    {
                        up_fields.push(("observedHeadBlock".into(), ohb.clone()));
                    }
                    if let Some(ohh) = parsed.get("observedHeadHash").and_then(CoreNode::as_str) {
                        up_fields
                            .push(("observedHeadHash".into(), CoreNode::Str(ohh.to_lowercase())));
                    }
                    up_fields.push(("unparentedReason".into(), CoreNode::Str(up_reason.clone())));
                    up_fields.push(("frame".into(), inner_clone));
                    self.unparented_order.push(key.clone());
                    self.unparented_by_key
                        .insert(key, CoreNode::Object(up_fields));
                } else {
                    self.duplicate_frames_skipped += 1;
                }
                self.streams_seen.insert(stream_name.clone());
                self.last_valid_key_in_segment = Some(JournalBusinessKey {
                    run_id,
                    stream_name,
                    connection_epoch,
                    seq,
                    target_block: Some(target_block),
                });
                return;
            }

            let parent_block = parsed.get("parentBlock").and_then(CoreNode::as_safe_i64);
            let parent_hash = parsed
                .get("parentBlockHash")
                .and_then(CoreNode::as_str)
                .filter(|s| is_full_hash_64(s));
            let (Some(tb), Some(pb), Some(pbh), Some(seq), Some(recv_ms), Some(_exp)) = (
                target_block.filter(|&n| n >= 1),
                parent_block,
                parent_hash,
                seq,
                received_at_ms,
                earliest_exp,
            ) else {
                self.malformed_lines += 1;
                let is_tail = meta.is_last_line_of_segment;
                if is_tail {
                    self.truncated_tail_lines += 1;
                }
                let idx = self.record_parse_gap(
                    if is_tail {
                        RecordingGapReason::TruncatedTail
                    } else {
                        RecordingGapReason::MalformedRecord
                    },
                    meta,
                    Some("invalid_frame_record_fields".to_string()),
                );
                self.last_line_was_malformed_gap_idx = Some(idx);
                return;
            };
            if pb != tb - 1 {
                self.malformed_lines += 1;
                let is_tail = meta.is_last_line_of_segment;
                if is_tail {
                    self.truncated_tail_lines += 1;
                }
                let idx = self.record_parse_gap(
                    if is_tail {
                        RecordingGapReason::TruncatedTail
                    } else {
                        RecordingGapReason::MalformedRecord
                    },
                    meta,
                    Some("invalid_frame_record_fields".to_string()),
                );
                self.last_line_was_malformed_gap_idx = Some(idx);
                return;
            }
            if !self.matches_block_filter(tb) {
                self.skipped_out_of_filter += 1;
                return;
            }
            let hash_lower = pbh.to_ascii_lowercase();
            let parent_ts = parsed
                .get("parentTimestampSec")
                .and_then(CoreNode::as_safe_i64);
            let is_sub = parsed.get("submitted").and_then(CoreNode::as_bool) == Some(true)
                || frame_obj.get("submitted").and_then(CoreNode::as_bool) == Some(true);
            let frame_key = format!("{connection_epoch}|{seq}");
            let mut was_dup = false;
            {
                let bucket = self.get_or_create_bucket(
                    tb,
                    pb,
                    &hash_lower,
                    &stream_name,
                    parent_ts,
                    recv_ms,
                );
                if let Some(existing) = bucket.frames_by_key.get_mut(&frame_key) {
                    was_dup = true;
                    if is_sub {
                        existing.submitted = true;
                    }
                    collect_submission_ids(
                        &mut existing.submission_ids,
                        parsed.get("submissionId"),
                    );
                    collect_submission_ids(
                        &mut existing.submission_ids,
                        parsed.get("submissionIds"),
                    );
                    collect_submission_ids(
                        &mut existing.submission_ids,
                        frame_obj.get("submissionId"),
                    );
                    collect_submission_ids(
                        &mut existing.submission_ids,
                        frame_obj.get("submissionIds"),
                    );
                } else {
                    let mut sub_ids = Vec::new();
                    collect_submission_ids(&mut sub_ids, parsed.get("submissionId"));
                    collect_submission_ids(&mut sub_ids, parsed.get("submissionIds"));
                    collect_submission_ids(&mut sub_ids, frame_obj.get("submissionId"));
                    collect_submission_ids(&mut sub_ids, frame_obj.get("submissionIds"));
                    let had_pending =
                        if let Some(pids) = bucket.pending_marks_by_key.remove(&frame_key) {
                            for id in pids {
                                push_unique_str(&mut sub_ids, id);
                            }
                            true
                        } else {
                            false
                        };
                    let mut base_frame = frame_obj.clone();
                    let same_epoch = frame_obj
                        .get("connectionEpoch")
                        .and_then(CoreNode::as_safe_i64)
                        == Some(connection_epoch);
                    let same_run = match &run_id {
                        None => true,
                        Some(r) => {
                            frame_obj.get("runId").and_then(CoreNode::as_str) == Some(r.as_str())
                        }
                    };
                    if !same_epoch || !same_run {
                        base_frame.set_field("connectionEpoch", CoreNode::Int(connection_epoch));
                        if let Some(r) = &run_id {
                            base_frame.set_field("runId", CoreNode::Str(r.clone()));
                        }
                    }
                    bucket.frames_order.push(frame_key.clone());
                    bucket.frames_by_key.insert(
                        frame_key,
                        MutableFrameEntry {
                            run_id: run_id.clone(),
                            base_frame,
                            seq,
                            received_at_ms: recv_ms,
                            connection_epoch,
                            submitted: is_sub || had_pending,
                            submission_ids: sub_ids,
                        },
                    );
                }
                if recv_ms > bucket.max_received_at_ms {
                    bucket.max_received_at_ms = recv_ms;
                }
            }
            if was_dup {
                self.duplicate_frames_skipped += 1;
            } else {
                self.parsed_frames += 1;
            }
            self.streams_seen.insert(stream_name.clone());
            self.last_valid_key_in_segment = Some(JournalBusinessKey {
                run_id,
                stream_name,
                connection_epoch,
                seq,
                target_block: Some(Some(tb)),
            });
        }

        pub fn finalize(self) -> ParsedJournalOutput {
            let mut canonical_keys: Vec<String> = Vec::new();
            let mut canonical: HashMap<String, &RawBucket> = HashMap::new();
            for bk in &self.buckets_order {
                let Some(bucket) = self.buckets.get(bk) else {
                    continue;
                };
                if bucket.frames_by_key.is_empty() {
                    continue;
                }
                let key = format!("{}|{}", bucket.target_block, bucket.stream_name);
                let replace = match canonical.get(&key) {
                    None => {
                        canonical_keys.push(key.clone());
                        true
                    }
                    Some(ex) => {
                        bucket.max_received_at_ms > ex.max_received_at_ms
                            || (bucket.max_received_at_ms == ex.max_received_at_ms
                                && bucket.frames_by_key.len() > ex.frames_by_key.len())
                    }
                };
                if replace {
                    canonical.insert(key, bucket);
                }
            }
            let max_per_bundle: Option<usize> = self
                .opts
                .max_frames_per_bundle
                .filter(|&v| is_safe_integer(v) && v > 0.0)
                .map(|v| v as usize);

            let mut sorted_buckets: Vec<&RawBucket> = canonical_keys
                .iter()
                .filter_map(|k| canonical.get(k).copied())
                .collect();
            sorted_buckets.sort_by(|a, b| {
                a.target_block
                    .cmp(&b.target_block)
                    .then_with(|| a.stream_name.cmp(&b.stream_name))
            });

            let mut bundles = Vec::with_capacity(sorted_buckets.len());
            for bucket in &sorted_buckets {
                let mut materialized: Vec<(f64, i64, i64, bool, CoreNode)> = Vec::new();
                for fk in &bucket.frames_order {
                    let Some(entry) = bucket.frames_by_key.get(fk) else {
                        continue;
                    };
                    let mut ids = entry.submission_ids.clone();
                    let biz_key = format!(
                        "{}|{}|{}",
                        bucket.stream_name, entry.connection_epoch, entry.seq
                    );
                    let lifecycles = self.lifecycle_by_key.get(&biz_key);
                    let mut eval_facts: Option<CoreNode> = None;
                    let mut eval_outcome: Option<String> = None;
                    let mut r2_funnel: Option<CoreNode> = None;
                    let mut enum_bd: Option<CoreNode> = None;
                    let mut lc_sub = false;
                    if let Some(lcs) = lifecycles {
                        for lc in lcs {
                            if let Some(rf) = lc.get("recordingFacts") {
                                eval_facts = Some(rf.clone());
                            }
                            if let Some(eo) = lc
                                .get("evalOutcome")
                                .and_then(CoreNode::as_str)
                                .filter(|s| !s.is_empty())
                            {
                                eval_outcome = Some(eo.to_string());
                            }
                            if let Some(f) = lc.get("r2WitnessFunnel") {
                                r2_funnel = Some(f.clone());
                            }
                            if let Some(eb) = lc.get("enumBreakdown") {
                                enum_bd = Some(eb.clone());
                            }
                            if lc.get("lifecycleOutcome").and_then(CoreNode::as_str)
                                == Some("submitted")
                            {
                                lc_sub = true;
                            }
                            if let Some(sid) = lc
                                .get("submissionId")
                                .and_then(CoreNode::as_str)
                                .filter(|s| !s.is_empty())
                            {
                                push_unique_str(&mut ids, sid.to_string());
                            }
                        }
                    }
                    let is_sub = entry.submitted || lc_sub;
                    let node = if is_sub
                        || !ids.is_empty()
                        || lifecycles.is_some()
                        || eval_facts.is_some()
                        || entry.run_id.is_some()
                    {
                        let mut f = entry.base_frame.clone();
                        if let Some(r) = &entry.run_id {
                            f.set_field("runId", CoreNode::Str(r.clone()));
                        }
                        f.set_field("connectionEpoch", CoreNode::Int(entry.connection_epoch));
                        if is_sub {
                            f.set_field("submitted", CoreNode::Bool(true));
                        }
                        if !ids.is_empty() {
                            f.set_field("submissionIds", str_vec_node(&ids));
                        }
                        if let Some(lcs) = lifecycles {
                            f.set_field("lifecycleOutcomes", CoreNode::Array(lcs.clone()));
                        }
                        if let Some(ef) = eval_facts {
                            f.set_field("evaluationFacts", ef);
                        }
                        if let Some(eo) = eval_outcome {
                            f.set_field("evalOutcome", CoreNode::Str(eo));
                        }
                        if let Some(rf) = r2_funnel {
                            f.set_field("r2WitnessFunnel", rf);
                        }
                        if let Some(eb) = enum_bd {
                            f.set_field("enumBreakdown", eb);
                        }
                        f
                    } else {
                        entry.base_frame.clone()
                    };
                    materialized.push((
                        entry.received_at_ms,
                        entry.connection_epoch,
                        entry.seq,
                        is_sub,
                        node,
                    ));
                }
                let cmp_frame =
                    |a: &(f64, i64, i64, bool, CoreNode), b: &(f64, i64, i64, bool, CoreNode)| {
                        a.0.total_cmp(&b.0)
                            .then_with(|| a.1.cmp(&b.1))
                            .then_with(|| a.2.cmp(&b.2))
                    };
                materialized.sort_by(cmp_frame);
                let retained: Vec<CoreNode> = match max_per_bundle {
                    None => materialized.into_iter().map(|x| x.4).collect(),
                    Some(cap) if materialized.len() <= cap => {
                        materialized.into_iter().map(|x| x.4).collect()
                    }
                    Some(cap) => {
                        let (mut subs, nons): (Vec<_>, Vec<_>) =
                            materialized.into_iter().partition(|x| x.3);
                        if subs.len() >= cap {
                            subs.truncate(cap);
                            subs.into_iter().map(|x| x.4).collect()
                        } else {
                            let rem = cap - subs.len();
                            subs.extend(nons.into_iter().take(rem));
                            subs.sort_by(cmp_frame);
                            subs.into_iter().map(|x| x.4).collect()
                        }
                    }
                };
                bundles.push(ParsedBundleSummary {
                    parent_block: bucket.parent_block,
                    parent_block_hash: bucket.parent_block_hash.clone(),
                    parent_timestamp_sec: bucket.parent_timestamp_sec,
                    stream_name: bucket.stream_name.clone(),
                    policy: self.policies_by_stream.get(&bucket.stream_name).cloned(),
                    frames: retained,
                });
            }

            let unparented_frames: Vec<CoreNode> = self
                .unparented_order
                .iter()
                .filter_map(|k| self.unparented_by_key.get(k).cloned())
                .collect();
            let mut all_gaps = self.recording_gaps;
            let mut missing_lifecycle_keys = Vec::new();
            let lc_active = self.opts.require_lifecycle_coverage
                || self.lifecycle_lines > 0
                || self
                    .close_marker
                    .as_ref()
                    .is_some_and(|cm| cm.recorded_lifecycle_events > 0);
            if lc_active {
                let mut input_order: Vec<String> = Vec::new();
                let mut input_keys: HashMap<String, JournalBusinessKey> = HashMap::new();
                for ck in &canonical_keys {
                    let Some(bucket) = canonical.get(ck) else {
                        continue;
                    };
                    for fk in &bucket.frames_order {
                        let Some(entry) = bucket.frames_by_key.get(fk) else {
                            continue;
                        };
                        let k = format!(
                            "{}|{}|{}",
                            bucket.stream_name, entry.connection_epoch, entry.seq
                        );
                        if let std::collections::hash_map::Entry::Vacant(v) = input_keys.entry(k) {
                            input_order.push(v.key().clone());
                            v.insert(JournalBusinessKey {
                                run_id: entry.run_id.clone(),
                                stream_name: bucket.stream_name.clone(),
                                connection_epoch: entry.connection_epoch,
                                seq: entry.seq,
                                target_block: Some(Some(bucket.target_block)),
                            });
                        }
                    }
                }
                for up in &unparented_frames {
                    let sn = up
                        .get("streamName")
                        .and_then(CoreNode::as_str)
                        .unwrap_or("bombora")
                        .to_string();
                    let ce = normalize_epoch(up.get("connectionEpoch"));
                    let seq = up.get("seq").and_then(CoreNode::as_safe_i64).unwrap_or(0);
                    let k = format!("{sn}|{ce}|{seq}");
                    if let std::collections::hash_map::Entry::Vacant(v) = input_keys.entry(k) {
                        input_order.push(v.key().clone());
                        v.insert(JournalBusinessKey {
                            run_id: up
                                .get("runId")
                                .and_then(CoreNode::as_str)
                                .map(str::to_string),
                            stream_name: sn,
                            connection_epoch: ce,
                            seq,
                            target_block: Some(
                                up.get("targetBlock").and_then(CoreNode::as_safe_i64),
                            ),
                        });
                    }
                }
                let mut first_missing: Option<JournalBusinessKey> = None;
                let mut last_missing: Option<JournalBusinessKey> = None;
                for k in input_order {
                    if !self.lifecycle_by_key.contains_key(&k) {
                        if let Some(bk) = input_keys.get(&k) {
                            if first_missing.is_none() {
                                first_missing = Some(bk.clone());
                            }
                            last_missing = Some(bk.clone());
                        }
                        missing_lifecycle_keys.push(k);
                    }
                }
                if !missing_lifecycle_keys.is_empty() {
                    all_gaps.push(RecordingGapRecord {
                        reason: RecordingGapReason::MissingLifecycle,
                        run_id: None,
                        stream_name: first_missing.as_ref().map(|k| k.stream_name.clone()),
                        segment_index: None,
                        segment_path: None,
                        first_key: first_missing,
                        last_key: last_missing,
                        lost_count: missing_lifecycle_keys.len() as i64,
                        timestamp_ms: self.now_ms,
                        error_message: Some(format!(
                            "{} recorded input frame(s) missing lifecycle records",
                            missing_lifecycle_keys.len()
                        )),
                    });
                }
            }

            let has_block_filter = self.opts.target_blocks.is_some()
                || self.opts.from_block.is_some()
                || self.opts.to_block.is_some();
            let total_input_frames = (self.parsed_frames + unparented_frames.len()) as i64;
            let is_v2 = self.opts.require_close_marker
                || self.close_marker.is_some()
                || self.lifecycle_lines > 0
                || self.max_observed_segment_index > 0
                || self.saw_v2_frame_envelope;
            if let Some(cm) = &self.close_marker {
                let ts = cm.closed_at_ms.unwrap_or(self.now_ms);
                if !cm.clean || cm.write_errors > 0 || cm.queue_dropped > 0 {
                    all_gaps.push(RecordingGapRecord {
                        reason: RecordingGapReason::UncleanClose,
                        run_id: cm.run_id.clone(),
                        stream_name: None,
                        segment_index: Some(cm.final_segment_index),
                        segment_path: None,
                        first_key: None,
                        last_key: None,
                        lost_count: (cm.write_errors + cm.queue_dropped).max(1),
                        timestamp_ms: ts,
                        error_message: Some(format!(
                            "recorder closed uncleanly (clean={}, writeErrors={}, queueDropped={})",
                            cm.clean, cm.write_errors, cm.queue_dropped
                        )),
                    });
                }
                if self.max_observed_segment_index >= 0
                    && cm.final_segment_index != self.max_observed_segment_index
                {
                    all_gaps.push(RecordingGapRecord {
                        reason: RecordingGapReason::MissingSegment,
                        run_id: cm.run_id.clone(),
                        stream_name: None,
                        segment_index: Some(cm.final_segment_index),
                        segment_path: None,
                        first_key: None,
                        last_key: None,
                        lost_count: (cm.final_segment_index - self.max_observed_segment_index)
                            .abs()
                            .max(1),
                        timestamp_ms: ts,
                        error_message: Some(format!(
                            "recorder_close finalSegmentIndex={} mismatches max observed segment index={}",
                            cm.final_segment_index, self.max_observed_segment_index
                        )),
                    });
                }
                if !has_block_filter {
                    if total_input_frames < cm.recorded_frames {
                        all_gaps.push(RecordingGapRecord {
                            reason: RecordingGapReason::CountMismatch,
                            run_id: cm.run_id.clone(),
                            stream_name: None,
                            segment_index: None,
                            segment_path: None,
                            first_key: None,
                            last_key: None,
                            lost_count: cm.recorded_frames - total_input_frames,
                            timestamp_ms: ts,
                            error_message: Some(format!(
                                "readback frames={total_input_frames} < recorder_close recordedFrames={}",
                                cm.recorded_frames
                            )),
                        });
                    }
                    if (self.lifecycle_lines as i64) < cm.recorded_lifecycle_events {
                        all_gaps.push(RecordingGapRecord {
                            reason: RecordingGapReason::CountMismatch,
                            run_id: cm.run_id.clone(),
                            stream_name: None,
                            segment_index: None,
                            segment_path: None,
                            first_key: None,
                            last_key: None,
                            lost_count: cm.recorded_lifecycle_events - (self.lifecycle_lines as i64),
                            timestamp_ms: ts,
                            error_message: Some(format!(
                                "readback lifecycleEvents={} < recorder_close recordedLifecycleEvents={}",
                                self.lifecycle_lines, cm.recorded_lifecycle_events
                            )),
                        });
                    }
                }
            } else if is_v2 && (total_input_frames > 0 || self.lifecycle_lines > 0) {
                all_gaps.push(RecordingGapRecord {
                    reason: RecordingGapReason::MissingCloseMarker,
                    run_id: None,
                    stream_name: None,
                    segment_index: (self.max_observed_segment_index >= 0)
                        .then_some(self.max_observed_segment_index),
                    segment_path: None,
                    first_key: None,
                    last_key: None,
                    lost_count: 1,
                    timestamp_ms: self.now_ms,
                    error_message: Some(
                        "missing clean recorder_close integrity marker (possible final write failure or crash)"
                            .to_string(),
                    ),
                });
            }

            let blocks_covered: HashSet<i64> = bundles.iter().map(|b| b.parent_block + 1).collect();
            let has_incomplete_data = self.truncated || !all_gaps.is_empty();
            let completeness_status = if has_incomplete_data {
                "incomplete_unknown"
            } else {
                "complete"
            };
            let stats = ParsedStats {
                total_lines: self.total_lines,
                policy_lines: self.policy_lines,
                parsed_frames: self.parsed_frames,
                unparented_frames: unparented_frames.len(),
                lifecycle_lines: self.lifecycle_lines,
                keepalive_lines: self.keepalive_lines,
                connectivity_lines: self.connectivity_lines,
                gap_marker_lines: self.gap_marker_lines,
                malformed_lines: self.malformed_lines,
                truncated_tail_lines: self.truncated_tail_lines,
                duplicate_frames_skipped: self.duplicate_frames_skipped,
                missing_lifecycle_frames: missing_lifecycle_keys.len(),
                skipped_out_of_filter: self.skipped_out_of_filter,
                blocks_covered: blocks_covered.len(),
                streams_covered: self.streams_seen.into_iter().collect(),
            };
            ParsedJournalOutput {
                bundles,
                unparented_frames,
                lifecycle_order: self.lifecycle_order,
                lifecycle_by_key: self.lifecycle_by_key,
                keepalive_events: self.keepalive_events,
                connectivity_events: self.connectivity_events,
                missing_lifecycle_keys,
                close_marker: self.close_marker,
                recording_gaps: all_gaps,
                has_incomplete_data,
                completeness_status,
                truncated: self.truncated,
                segment_files_read: self.segment_files_read,
                stats,
            }
        }
    }

    pub fn reconcile_recorded_frames_core(
        parsed: &ParsedJournalOutput,
        expected_ingress_keys: Option<&[String]>,
    ) -> ReconciliationSummary {
        let mut present_keys: HashSet<String> = HashSet::new();
        let mut not_run_amount_count = 0usize;
        let mut unknown_amount_count = 0usize;
        let mut ok_amount_count = 0usize;
        let mut revert_amount_count = 0usize;
        for b in &parsed.bundles {
            for f in &b.frames {
                let sn = f
                    .get("streamName")
                    .and_then(CoreNode::as_str)
                    .unwrap_or(&b.stream_name);
                let ce = normalize_epoch(f.get("connectionEpoch"));
                let seq = f.get("seq").and_then(CoreNode::as_safe_i64).unwrap_or(0);
                present_keys.insert(format!("{sn}|{ce}|{seq}"));
                if let Some(cycs) = f
                    .get("evaluationFacts")
                    .and_then(|ef| ef.get("cycleExecutions"))
                    .and_then(CoreNode::as_array)
                {
                    for cyc in cycs {
                        if let Some(amts) = cyc.get("amounts").and_then(CoreNode::as_array) {
                            for amt in amts {
                                match amt.get("status").and_then(CoreNode::as_str) {
                                    Some("not_run") => not_run_amount_count += 1,
                                    Some("unknown") => unknown_amount_count += 1,
                                    Some("ok") => ok_amount_count += 1,
                                    Some("revert") => revert_amount_count += 1,
                                    _ => {}
                                }
                            }
                        }
                    }
                }
            }
        }
        for up in &parsed.unparented_frames {
            let sn = up
                .get("streamName")
                .and_then(CoreNode::as_str)
                .unwrap_or("bombora");
            let ce = normalize_epoch(up.get("connectionEpoch"));
            let seq = up.get("seq").and_then(CoreNode::as_safe_i64).unwrap_or(0);
            present_keys.insert(format!("{sn}|{ce}|{seq}"));
        }
        let mut expected_set_len = None;
        let mut missing_keys = Vec::new();
        if let Some(expected) = expected_ingress_keys {
            let mut seen_exp: Vec<String> = Vec::new();
            for k in expected {
                push_unique_str(&mut seen_exp, k.clone());
            }
            expected_set_len = Some(seen_exp.len());
            for k in seen_exp {
                if !present_keys.contains(&k) {
                    missing_keys.push(k);
                }
            }
        }
        let total_gap_lost_records: i64 = parsed.recording_gaps.iter().map(|g| g.lost_count).sum();
        ReconciliationSummary {
            expected_ingress_keys: expected_set_len,
            readback_unique_frame_keys: present_keys.len(),
            duplicate_frame_keys_skipped: parsed.stats.duplicate_frames_skipped,
            missing_keys,
            missing_lifecycle_keys: parsed.missing_lifecycle_keys.clone(),
            missing_lifecycle_keys_count: parsed.missing_lifecycle_keys.len(),
            unparented_frames: parsed.unparented_frames.len(),
            lifecycle_events: parsed.stats.lifecycle_lines,
            not_run_amount_count,
            unknown_amount_count,
            ok_amount_count,
            revert_amount_count,
            completeness_status: parsed.completeness_status,
            incomplete_ranges_count: parsed.recording_gaps.len(),
            total_gap_lost_records,
        }
    }

    // ---- Pure Logic Recorder Core (matches `LiveStateStreamFrameRecorder` + Wave C G7) ---------

    #[derive(Debug, Clone)]
    pub struct RecorderConfigCore {
        pub file_path: String,
        pub run_id: Option<String>,
        pub max_frames_per_block: Option<f64>,
        pub max_total_bytes: Option<f64>,
        pub max_segment_bytes: Option<f64>,
        pub rotate_segments: Option<bool>,
        pub max_submitted_bytes: Option<f64>,
        pub max_queue: Option<f64>,
        pub max_queue_bytes: Option<f64>,
        pub g7_unclean_close_marker: bool,
    }

    struct StreamBlockState {
        frames_recorded: usize,
        saw_active_frame: bool,
        withdrawal_recorded_after_active: bool,
        emitted_frame_keys: HashSet<String>,
    }

    struct PendingFutureBucket {
        stream_name: String,
        target_block: i64,
        snaps: Vec<CoreNode>,
        seen_keys: HashSet<String>,
    }

    struct QueuedWrite {
        segment_index: i64,
        payload: String,
        byte_len: usize,
        key: Option<JournalBusinessKey>,
        is_gap_marker: bool,
        is_close_marker: bool,
    }

    pub struct RecorderCore {
        file_path: String,
        run_id: Option<String>,
        max_frames_per_block: Option<usize>,
        rotate_segments: bool,
        max_segment_bytes: usize,
        hard_max_total_bytes: Option<usize>,
        hard_max_submitted_bytes: Option<usize>,
        max_queue: usize,
        max_queue_bytes: usize,
        g7_unclean_close_marker: bool,
        now_ms: i64,
        policies_by_stream: HashMap<String, CoreNode>,
        policy_emitted_streams: HashSet<String>,
        block_order_by_stream: HashMap<String, Vec<i64>>,
        block_states_by_stream: HashMap<String, HashMap<i64, StreamBlockState>>,
        emitted_unparented_order: Vec<String>,
        emitted_unparented_keys: HashSet<String>,
        pending_future_order: Vec<String>,
        pending_future: HashMap<String, PendingFutureBucket>,
        queue: Vec<QueuedWrite>,
        recording_gaps: Vec<RecordingGapRecord>,
        pending_gap_markers: Vec<RecordingGapRecord>,
        closed: bool,
        current_segment_index: i64,
        segments_rotated: i64,
        current_segment_bytes: usize,
        queued_bytes: usize,
        last_write_failed: bool,
        recorded_frames: i64,
        recorded_unparented_frames: i64,
        recorded_submitted_frames: i64,
        recorded_submitted_marks: i64,
        recorded_lifecycle_events: i64,
        recorded_policies: i64,
        recorded_gap_markers: i64,
        dropped_duplicate: i64,
        dropped_block_cap: i64,
        dropped_byte_cap: i64,
        dropped_submitted_byte_cap: i64,
        dropped_queue_full: i64,
        dropped_invalid_parent: i64,
        bytes_queued_or_written: usize,
        submitted_bytes_queued_or_written: usize,
        bytes_written: usize,
        write_errors: i64,
        total_gap_lost_records: i64,
        pub warnings: Vec<String>,
        pub errors: Vec<String>,
    }

    impl RecorderCore {
        pub fn new(cfg: RecorderConfigCore, now_ms: i64) -> Self {
            let max_frames_per_block = cfg
                .max_frames_per_block
                .filter(|&v| v.is_finite() && v > 0.0)
                .map(|v| v.floor() as usize);
            let is_legacy = cfg.rotate_segments != Some(true)
                && cfg.max_segment_bytes.is_none()
                && cfg.max_total_bytes.is_some_and(|v| {
                    v.is_finite() && v < DEFAULT_STATE_STREAM_FRAMES_MAX_BYTES as f64
                });
            let seg_cand = cfg.max_segment_bytes.unwrap_or_else(|| {
                cfg.max_total_bytes
                    .filter(|&v| v >= DEFAULT_STATE_STREAM_FRAMES_MAX_BYTES as f64)
                    .unwrap_or(DEFAULT_STATE_STREAM_FRAMES_MAX_BYTES as f64)
            });
            let max_segment_bytes = (seg_cand.floor().max(1024.0)) as usize;
            let hard_max_total_bytes = is_legacy
                .then(|| cfg.max_total_bytes.unwrap_or(1024.0).floor().max(1024.0) as usize);
            let hard_max_submitted_bytes = is_legacy.then(|| {
                cfg.max_submitted_bytes
                    .unwrap_or(DEFAULT_STATE_STREAM_SUBMITTED_FRAMES_MAX_BYTES as f64)
                    .floor()
                    .max(1024.0) as usize
            });
            let max_queue = cfg
                .max_queue
                .unwrap_or(DEFAULT_STATE_STREAM_FRAMES_MAX_QUEUE as f64)
                .floor()
                .max(1.0) as usize;
            let max_queue_bytes = cfg
                .max_queue_bytes
                .unwrap_or(DEFAULT_STATE_STREAM_FRAMES_MAX_QUEUE_BYTES as f64)
                .floor()
                .max(4096.0) as usize;
            let run_id = cfg
                .run_id
                .as_deref()
                .map(js_trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            Self {
                file_path: cfg.file_path,
                run_id,
                max_frames_per_block,
                rotate_segments: !is_legacy,
                max_segment_bytes,
                hard_max_total_bytes,
                hard_max_submitted_bytes,
                max_queue,
                max_queue_bytes,
                g7_unclean_close_marker: cfg.g7_unclean_close_marker,
                now_ms,
                policies_by_stream: HashMap::new(),
                policy_emitted_streams: HashSet::new(),
                block_order_by_stream: HashMap::new(),
                block_states_by_stream: HashMap::new(),
                emitted_unparented_order: Vec::new(),
                emitted_unparented_keys: HashSet::new(),
                pending_future_order: Vec::new(),
                pending_future: HashMap::new(),
                queue: Vec::new(),
                recording_gaps: Vec::new(),
                pending_gap_markers: Vec::new(),
                closed: false,
                current_segment_index: 0,
                segments_rotated: 0,
                current_segment_bytes: 0,
                queued_bytes: 0,
                last_write_failed: false,
                recorded_frames: 0,
                recorded_unparented_frames: 0,
                recorded_submitted_frames: 0,
                recorded_submitted_marks: 0,
                recorded_lifecycle_events: 0,
                recorded_policies: 0,
                recorded_gap_markers: 0,
                dropped_duplicate: 0,
                dropped_block_cap: 0,
                dropped_byte_cap: 0,
                dropped_submitted_byte_cap: 0,
                dropped_queue_full: 0,
                dropped_invalid_parent: 0,
                bytes_queued_or_written: 0,
                submitted_bytes_queued_or_written: 0,
                bytes_written: 0,
                write_errors: 0,
                total_gap_lost_records: 0,
                warnings: Vec::new(),
                errors: Vec::new(),
            }
        }

        pub fn set_stream_policy(&mut self, stream_name: &str, policy: CoreNode) {
            let key = {
                let t = js_trim(stream_name);
                if t.is_empty() { "bombora" } else { t }.to_string()
            };
            self.policies_by_stream.insert(key, policy);
        }

        fn record_gap(&mut self, gap: RecordingGapRecord) {
            self.total_gap_lost_records += gap.lost_count;
            let can_merge = self.recording_gaps.last().is_some_and(|prev| {
                prev.reason == gap.reason
                    && prev.stream_name == gap.stream_name
                    && prev.segment_index == gap.segment_index
                    && gap.reason == RecordingGapReason::QueueFull
                    && gap.timestamp_ms - prev.timestamp_ms <= 2_000
            });
            if let (true, Some(prev)) = (can_merge, self.recording_gaps.last_mut()) {
                let old_ts = prev.timestamp_ms;
                let old_lost = prev.lost_count;
                if let Some(lk) = gap.last_key {
                    prev.last_key = Some(lk);
                }
                prev.lost_count += gap.lost_count;
                prev.timestamp_ms = gap.timestamp_ms;
                let merged = prev.clone();
                if self.pending_gap_markers.last().is_some_and(|pm| {
                    pm.reason == merged.reason
                        && pm.timestamp_ms == old_ts
                        && pm.lost_count == old_lost
                }) {
                    if let Some(last_pm) = self.pending_gap_markers.last_mut() {
                        *last_pm = merged;
                    }
                } else if self.pending_gap_markers.len() < MAX_PENDING_GAP_MARKERS {
                    self.pending_gap_markers.push(merged);
                }
                return;
            }
            if self.recording_gaps.len() >= MAX_RECORDED_GAPS_IN_MEMORY {
                self.recording_gaps.remove(0);
            }
            self.recording_gaps.push(gap.clone());
            if self.pending_gap_markers.len() < MAX_PENDING_GAP_MARKERS {
                self.pending_gap_markers.push(gap);
            }
        }

        fn enqueue_write(
            &mut self,
            payload: String,
            key: Option<JournalBusinessKey>,
            is_submitted: bool,
            is_gap_marker: bool,
            is_close_marker: bool,
        ) -> bool {
            let byte_len = payload.len();
            let is_meta = is_gap_marker || is_close_marker;
            if !self.rotate_segments && !is_meta {
                if is_submitted {
                    if self
                        .hard_max_submitted_bytes
                        .is_some_and(|cap| self.submitted_bytes_queued_or_written + byte_len > cap)
                    {
                        self.dropped_submitted_byte_cap += 1;
                        return false;
                    }
                } else if self
                    .hard_max_total_bytes
                    .is_some_and(|cap| self.bytes_queued_or_written + byte_len > cap)
                {
                    self.dropped_byte_cap += 1;
                    return false;
                }
            }
            let queue_limit = if is_submitted {
                (self.max_queue * 4).max(1024)
            } else {
                self.max_queue
            };
            let byte_limit = if is_submitted {
                (self.max_queue_bytes * 2).max(64 * 1024 * 1024)
            } else {
                self.max_queue_bytes
            };
            let queue_full = !is_meta
                && (self.queue.len() >= queue_limit
                    || (!self.queue.is_empty() && self.queued_bytes + byte_len > byte_limit));
            if queue_full {
                self.dropped_queue_full += 1;
                let msg = format!(
                    "recording queue full (queued={}/{queue_limit}, queuedBytes={})",
                    self.queue.len(),
                    self.queued_bytes
                );
                let gap = RecordingGapRecord {
                    reason: RecordingGapReason::QueueFull,
                    run_id: self.run_id.clone(),
                    stream_name: key.as_ref().map(|k| k.stream_name.clone()),
                    segment_index: Some(self.current_segment_index),
                    segment_path: Some(segment_path(
                        &self.file_path,
                        self.current_segment_index as f64,
                    )),
                    first_key: key.clone(),
                    last_key: key,
                    lost_count: 1,
                    timestamp_ms: self.now_ms,
                    error_message: Some(msg.clone()),
                };
                self.record_gap(gap);
                self.warnings.push(msg);
                return false;
            }
            let mut seg_idx = self.current_segment_index;
            if self.rotate_segments && !is_close_marker {
                if self.current_segment_bytes > 0
                    && self.current_segment_bytes + byte_len > self.max_segment_bytes
                {
                    self.current_segment_index += 1;
                    self.segments_rotated += 1;
                    self.current_segment_bytes = 0;
                    seg_idx = self.current_segment_index;
                }
                self.current_segment_bytes += byte_len;
            } else if self.rotate_segments && is_close_marker {
                self.current_segment_bytes += byte_len;
            }
            if !is_meta {
                if is_submitted {
                    self.submitted_bytes_queued_or_written += byte_len;
                } else {
                    self.bytes_queued_or_written += byte_len;
                }
            }
            self.queued_bytes += byte_len;
            self.queue.push(QueuedWrite {
                segment_index: seg_idx,
                payload,
                byte_len,
                key,
                is_gap_marker,
                is_close_marker,
            });
            true
        }

        fn get_block_state(
            &mut self,
            stream_name: &str,
            target_block: i64,
        ) -> &mut StreamBlockState {
            let order = self
                .block_order_by_stream
                .entry(stream_name.to_string())
                .or_default();
            let by_block = self
                .block_states_by_stream
                .entry(stream_name.to_string())
                .or_default();
            if !by_block.contains_key(&target_block) {
                order.push(target_block);
                if by_block.len() >= 16 && !order.is_empty() {
                    let oldest = order.remove(0);
                    by_block.remove(&oldest);
                }
            }
            by_block
                .entry(target_block)
                .or_insert_with(|| StreamBlockState {
                    frames_recorded: 0,
                    saw_active_frame: false,
                    withdrawal_recorded_after_active: false,
                    emitted_frame_keys: HashSet::new(),
                })
        }

        fn prepare_policy_line(&self, stream_name: &str) -> (String, bool) {
            if let Some(pol) = (!self.policy_emitted_streams.contains(stream_name))
                .then(|| self.policies_by_stream.get(stream_name))
                .flatten()
            {
                let mut e = vec![
                    ("type".into(), CoreNode::Str("policy".into())),
                    (
                        "schema".into(),
                        CoreNode::Str(LIVE_STATE_STREAM_FRAMES_SCHEMA.into()),
                    ),
                ];
                if let Some(r) = &self.run_id {
                    e.push(("runId".into(), CoreNode::Str(r.clone())));
                }
                e.push(("streamName".into(), CoreNode::Str(stream_name.to_string())));
                e.push(("policy".into(), pol.clone()));
                let mut s = serde_json::to_string(&CoreNode::Object(e)).unwrap_or_default();
                s.push('\n');
                return (s, true);
            }
            (String::new(), false)
        }

        fn serialize_frame_payload(
            snap: &CoreNode,
            submitted_meta: Option<(Option<&str>, Option<i64>)>,
        ) -> CoreNode {
            let mut e = Vec::new();
            for k in [
                "streamName",
                "connectionEpoch",
                "seq",
                "targetBlock",
                "targetSlot",
            ] {
                if let Some(v) = snap.get(k) {
                    e.push((k.into(), v.clone()));
                }
            }
            if let Some(v) = snap.get("feeRecipient") {
                e.push(("feeRecipient".into(), v.clone()));
            }
            for k in [
                "hasTrustedMetadata",
                "receivedAtMs",
                "earliestExpiresAtMs",
                "venues",
                "pricedAddresses",
                "stateDiffAddresses",
                "withdrawnAddresses",
                "conflictingAddresses",
                "mergedStateDiff",
                "stateDiffDigest",
            ] {
                if let Some(v) = snap.get(k) {
                    e.push((k.into(), v.clone()));
                }
            }
            if let Some(v) = snap.get("venueInputDigests") {
                e.push(("venueInputDigests".into(), v.clone()));
            }
            if let Some((sub_id, _)) = submitted_meta {
                e.push(("submitted".into(), CoreNode::Bool(true)));
                if let Some(id) = sub_id {
                    e.push((
                        "submissionIds".into(),
                        CoreNode::Array(vec![CoreNode::Str(id.into())]),
                    ));
                }
            }
            CoreNode::Object(e)
        }

        fn serialize_frame_line(
            &self,
            stream_name: &str,
            snap: &CoreNode,
            parent_head: &CoreNode,
            submitted_meta: Option<(Option<&str>, Option<i64>)>,
        ) -> String {
            let mut e = vec![
                ("type".into(), CoreNode::Str("frame".into())),
                (
                    "schema".into(),
                    CoreNode::Str(LIVE_STATE_STREAM_FRAMES_SCHEMA.into()),
                ),
            ];
            if let Some(r) = &self.run_id {
                e.push(("runId".into(), CoreNode::Str(r.clone())));
            }
            e.push((
                "parentBlock".into(),
                parent_head
                    .get("number")
                    .cloned()
                    .unwrap_or(CoreNode::Int(0)),
            ));
            let hash_l = parent_head
                .get("hash")
                .and_then(CoreNode::as_str)
                .unwrap_or("")
                .to_lowercase();
            e.push(("parentBlockHash".into(), CoreNode::Str(hash_l)));
            if let Some(ts) = parent_head.get("timestamp") {
                e.push(("parentTimestampSec".into(), ts.clone()));
            }
            e.push(("streamName".into(), CoreNode::Str(stream_name.to_string())));
            if let Some(ce) = snap.get("connectionEpoch") {
                e.push(("connectionEpoch".into(), ce.clone()));
            }
            if let Some(seq) = snap.get("seq") {
                e.push(("seq".into(), seq.clone()));
            }
            if let Some((sub_id, wave)) = submitted_meta {
                e.push(("submitted".into(), CoreNode::Bool(true)));
                if let Some(id) = sub_id {
                    e.push(("submissionId".into(), CoreNode::Str(id.into())));
                }
                if let Some(w) = wave {
                    e.push(("wave".into(), CoreNode::Int(w)));
                }
            }
            e.push((
                "frame".into(),
                Self::serialize_frame_payload(snap, submitted_meta),
            ));
            let mut s = serde_json::to_string(&CoreNode::Object(e)).unwrap_or_default();
            s.push('\n');
            s
        }

        fn enqueue_unparented_frame(
            &mut self,
            stream_name: &str,
            snap: &CoreNode,
            observed_head: Option<&CoreNode>,
            reason: &str,
        ) -> bool {
            let ce = snap
                .get("connectionEpoch")
                .and_then(CoreNode::as_safe_i64)
                .unwrap_or(1);
            let seq = snap.get("seq").and_then(CoreNode::as_safe_i64).unwrap_or(0);
            let dedup_key = format!("{stream_name}|{ce}|{seq}");
            if self.emitted_unparented_keys.contains(&dedup_key) {
                self.dropped_duplicate += 1;
                return false;
            }
            let (policy_line, emitting_policy) = self.prepare_policy_line(stream_name);
            let mut e = vec![
                ("type".into(), CoreNode::Str("frame".into())),
                (
                    "schema".into(),
                    CoreNode::Str(LIVE_STATE_STREAM_FRAMES_SCHEMA.into()),
                ),
            ];
            if let Some(r) = &self.run_id {
                e.push(("runId".into(), CoreNode::Str(r.clone())));
            }
            e.push(("parentBlock".into(), CoreNode::Null));
            e.push(("parentBlockHash".into(), CoreNode::Null));
            if let Some(oh) = observed_head {
                if let Some(n) = oh.get("number") {
                    e.push(("observedHeadBlock".into(), n.clone()));
                }
                if let Some(h) = oh.get("hash").and_then(CoreNode::as_str) {
                    e.push(("observedHeadHash".into(), CoreNode::Str(h.to_lowercase())));
                }
            }
            e.push(("unparentedReason".into(), CoreNode::Str(reason.to_string())));
            e.push(("streamName".into(), CoreNode::Str(stream_name.to_string())));
            e.push(("connectionEpoch".into(), CoreNode::Int(ce)));
            e.push(("seq".into(), CoreNode::Int(seq)));
            e.push(("frame".into(), Self::serialize_frame_payload(snap, None)));
            let mut frame_line = serde_json::to_string(&CoreNode::Object(e)).unwrap_or_default();
            frame_line.push('\n');
            let payload = format!("{policy_line}{frame_line}");
            let tb = snap.get("targetBlock").and_then(CoreNode::as_safe_i64);
            let biz_key = JournalBusinessKey {
                run_id: self.run_id.clone(),
                stream_name: stream_name.to_string(),
                connection_epoch: ce,
                seq,
                target_block: Some(tb),
            };
            if !self.enqueue_write(payload, Some(biz_key), false, false, false) {
                return false;
            }
            if self.emitted_unparented_keys.len() >= 8_192
                && !self.emitted_unparented_order.is_empty()
            {
                let oldest = self.emitted_unparented_order.remove(0);
                self.emitted_unparented_keys.remove(&oldest);
            }
            self.emitted_unparented_order.push(dedup_key.clone());
            self.emitted_unparented_keys.insert(dedup_key);
            if emitting_policy {
                self.policy_emitted_streams.insert(stream_name.to_string());
                self.recorded_policies += 1;
            }
            self.recorded_frames += 1;
            self.recorded_unparented_frames += 1;
            true
        }

        fn enqueue_frame_with_parent(
            &mut self,
            stream_name: &str,
            snap: &CoreNode,
            parent_head: &CoreNode,
        ) -> bool {
            let tb = snap
                .get("targetBlock")
                .and_then(CoreNode::as_safe_i64)
                .unwrap_or(0);
            let ce = snap
                .get("connectionEpoch")
                .and_then(CoreNode::as_safe_i64)
                .unwrap_or(1);
            let seq = snap.get("seq").and_then(CoreNode::as_safe_i64).unwrap_or(0);
            let emitted_key = format!("{ce}|{seq}");
            let is_withdrawal = snap.get("activeVenueCount").and_then(CoreNode::as_f64)
                == Some(0.0)
                || snap.get("slotCount").and_then(CoreNode::as_f64) == Some(0.0);
            {
                let max_per_block = self.max_frames_per_block;
                let st = self.get_block_state(stream_name, tb);
                if st.emitted_frame_keys.contains(&emitted_key) {
                    self.dropped_duplicate += 1;
                    return false;
                }
                if max_per_block.is_some_and(|cap| st.frames_recorded >= cap) {
                    let allow = is_withdrawal
                        && st.saw_active_frame
                        && !st.withdrawal_recorded_after_active;
                    if !allow {
                        self.dropped_block_cap += 1;
                        return false;
                    }
                }
            }
            let (policy_line, emitting_policy) = self.prepare_policy_line(stream_name);
            let frame_line = self.serialize_frame_line(stream_name, snap, parent_head, None);
            let payload = format!("{policy_line}{frame_line}");
            let biz_key = JournalBusinessKey {
                run_id: self.run_id.clone(),
                stream_name: stream_name.to_string(),
                connection_epoch: ce,
                seq,
                target_block: Some(Some(tb)),
            };
            if !self.enqueue_write(payload, Some(biz_key), false, false, false) {
                return false;
            }
            if emitting_policy {
                self.policy_emitted_streams.insert(stream_name.to_string());
                self.recorded_policies += 1;
            }
            let st = self.get_block_state(stream_name, tb);
            st.emitted_frame_keys.insert(emitted_key);
            st.frames_recorded += 1;
            if !is_withdrawal {
                st.saw_active_frame = true;
            } else if st.saw_active_frame {
                st.withdrawal_recorded_after_active = true;
            }
            self.recorded_frames += 1;
            true
        }

        fn prune_future_buckets(&mut self, current_head_num: i64) {
            let expired: Vec<String> = self
                .pending_future_order
                .iter()
                .filter(|k| {
                    self.pending_future
                        .get(*k)
                        .is_some_and(|b| b.target_block <= current_head_num)
                })
                .cloned()
                .collect();
            for k in expired {
                self.pending_future_order.retain(|x| x != &k);
                if let Some(bucket) = self
                    .pending_future
                    .remove(&k)
                    .filter(|_| self.rotate_segments)
                {
                    for snap in bucket.snaps {
                        self.enqueue_unparented_frame(
                            &bucket.stream_name,
                            &snap,
                            None,
                            "future_block_head_skipped",
                        );
                    }
                }
            }
        }

        pub fn record_snapshot(
            &mut self,
            stream_name_in: &str,
            snap: &CoreNode,
            parent_head: Option<&CoreNode>,
        ) -> bool {
            if self.closed {
                return false;
            }
            let sn_raw = if !stream_name_in.is_empty() {
                stream_name_in
            } else {
                snap.get("streamName")
                    .and_then(CoreNode::as_str)
                    .unwrap_or("bombora")
            };
            let sn = js_trim(sn_raw);
            let stream_name = if sn.is_empty() { "bombora" } else { sn }.to_string();
            let tb_opt = snap
                .get("targetBlock")
                .and_then(CoreNode::as_safe_i64)
                .filter(|&n| n >= 1);
            let Some(tb) = tb_opt else {
                self.dropped_invalid_parent += 1;
                if !self.rotate_segments {
                    return false;
                }
                return self.enqueue_unparented_frame(
                    &stream_name,
                    snap,
                    parent_head,
                    "missing_target_block",
                );
            };
            let valid_head = parent_head.filter(|h| {
                h.get("hash")
                    .and_then(CoreNode::as_str)
                    .is_some_and(is_full_hash_64)
            });
            let Some(ph) = valid_head else {
                self.dropped_invalid_parent += 1;
                if !self.rotate_segments {
                    return false;
                }
                return self.enqueue_unparented_frame(&stream_name, snap, None, "no_parent_head");
            };
            let head_num = ph
                .get("number")
                .and_then(CoreNode::as_safe_i64)
                .unwrap_or(0);
            if head_num == tb - 1 {
                return self.enqueue_frame_with_parent(&stream_name, snap, ph);
            }
            if tb == head_num + 2 {
                self.prune_future_buckets(head_num);
                let bkey = format!("{stream_name}|{tb}");
                if !self.pending_future.contains_key(&bkey) {
                    self.pending_future_order.push(bkey.clone());
                    self.pending_future.insert(
                        bkey.clone(),
                        PendingFutureBucket {
                            stream_name: stream_name.clone(),
                            target_block: tb,
                            snaps: Vec::new(),
                            seen_keys: HashSet::new(),
                        },
                    );
                }
                let ce = snap
                    .get("connectionEpoch")
                    .and_then(CoreNode::as_safe_i64)
                    .unwrap_or(1);
                let seq = snap.get("seq").and_then(CoreNode::as_safe_i64).unwrap_or(0);
                let fkey = format!("{ce}|{seq}");
                let cap = self.max_frames_per_block.map(|n| n + 1).unwrap_or(4096);
                if let Some(bucket) = self.pending_future.get_mut(&bkey) {
                    if bucket.seen_keys.contains(&fkey) {
                        self.dropped_duplicate += 1;
                        return false;
                    }
                    if bucket.snaps.len() >= cap {
                        self.dropped_block_cap += 1;
                        return false;
                    }
                    bucket.seen_keys.insert(fkey);
                    bucket.snaps.push(snap.clone());
                }
                return true;
            }
            self.dropped_invalid_parent += 1;
            if !self.rotate_segments {
                return false;
            }
            let reason = if tb <= head_num {
                "stale_target_block"
            } else {
                "future_block_mismatch"
            };
            self.enqueue_unparented_frame(&stream_name, snap, Some(ph), reason)
        }

        pub fn record_submitted_snapshot(
            &mut self,
            stream_name_in: &str,
            snap: &CoreNode,
            parent_head: Option<&CoreNode>,
            submission_id: Option<&str>,
            wave: Option<i64>,
        ) -> bool {
            if self.closed {
                return false;
            }
            let sn_raw = if !stream_name_in.is_empty() {
                stream_name_in
            } else {
                snap.get("streamName")
                    .and_then(CoreNode::as_str)
                    .unwrap_or("bombora")
            };
            let sn = js_trim(sn_raw);
            let stream_name = if sn.is_empty() { "bombora" } else { sn }.to_string();
            let Some(tb) = snap
                .get("targetBlock")
                .and_then(CoreNode::as_safe_i64)
                .filter(|&n| n >= 1)
            else {
                self.dropped_invalid_parent += 1;
                return false;
            };
            let valid_head = parent_head.filter(|h| {
                h.get("hash")
                    .and_then(CoreNode::as_str)
                    .is_some_and(is_full_hash_64)
                    && h.get("number").and_then(CoreNode::as_safe_i64) == Some(tb - 1)
            });
            let Some(ph) = valid_head else {
                self.dropped_invalid_parent += 1;
                return false;
            };
            let parent_hash_l = ph
                .get("hash")
                .and_then(CoreNode::as_str)
                .unwrap_or("")
                .to_lowercase();
            let ce = snap
                .get("connectionEpoch")
                .and_then(CoreNode::as_safe_i64)
                .unwrap_or(1);
            let seq = snap.get("seq").and_then(CoreNode::as_safe_i64).unwrap_or(0);
            let emitted_key = format!("{ce}|{seq}");
            let clean_sub_id = submission_id.map(js_trim).filter(|s| !s.is_empty());
            let biz_key = JournalBusinessKey {
                run_id: self.run_id.clone(),
                stream_name: stream_name.clone(),
                connection_epoch: ce,
                seq,
                target_block: Some(Some(tb)),
            };
            let already_emitted = self
                .get_block_state(&stream_name, tb)
                .emitted_frame_keys
                .contains(&emitted_key);
            if already_emitted {
                let mut e = vec![
                    ("type".into(), CoreNode::Str("frame_submitted_mark".into())),
                    (
                        "schema".into(),
                        CoreNode::Str(LIVE_STATE_STREAM_FRAMES_SCHEMA.into()),
                    ),
                ];
                if let Some(r) = &self.run_id {
                    e.push(("runId".into(), CoreNode::Str(r.clone())));
                }
                e.push(("streamName".into(), CoreNode::Str(stream_name)));
                e.push(("connectionEpoch".into(), CoreNode::Int(ce)));
                e.push(("targetBlock".into(), CoreNode::Int(tb)));
                e.push(("parentBlock".into(), CoreNode::Int(tb - 1)));
                e.push(("parentBlockHash".into(), CoreNode::Str(parent_hash_l)));
                e.push(("seq".into(), CoreNode::Int(seq)));
                e.push(("submitted".into(), CoreNode::Bool(true)));
                if let Some(id) = clean_sub_id {
                    e.push(("submissionId".into(), CoreNode::Str(id.to_string())));
                }
                if let Some(w) = wave {
                    e.push(("wave".into(), CoreNode::Int(w)));
                }
                let mut mark_line = serde_json::to_string(&CoreNode::Object(e)).unwrap_or_default();
                mark_line.push('\n');
                let ok = self.enqueue_write(mark_line, Some(biz_key), true, false, false);
                if ok {
                    self.recorded_submitted_marks += 1;
                }
                return ok;
            }
            let (policy_line, emitting_policy) = self.prepare_policy_line(&stream_name);
            let frame_line =
                self.serialize_frame_line(&stream_name, snap, ph, Some((clean_sub_id, wave)));
            let payload = format!("{policy_line}{frame_line}");
            if !self.enqueue_write(payload, Some(biz_key), true, false, false) {
                return false;
            }
            if emitting_policy {
                self.policy_emitted_streams.insert(stream_name.clone());
                self.recorded_policies += 1;
            }
            self.get_block_state(&stream_name, tb)
                .emitted_frame_keys
                .insert(emitted_key);
            self.recorded_frames += 1;
            self.recorded_submitted_frames += 1;
            true
        }

        pub fn record_frame_lifecycle(&mut self, input: &CoreNode) -> bool {
            if self.closed || !self.rotate_segments {
                return false;
            }
            let sn = input
                .get("streamName")
                .and_then(CoreNode::as_str)
                .map(js_trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("bombora")
                .to_string();
            let ce = input
                .get("connectionEpoch")
                .and_then(CoreNode::as_safe_i64)
                .unwrap_or(1);
            let seq = input
                .get("seq")
                .and_then(CoreNode::as_safe_i64)
                .unwrap_or(0);
            let lc_out = input
                .get("lifecycleOutcome")
                .and_then(CoreNode::as_str)
                .unwrap_or("unsubmitted");
            let eval_out = input.get("evalOutcome").and_then(CoreNode::as_str);
            let norm_reason = input
                .get("reason")
                .and_then(CoreNode::as_str)
                .map(js_trim)
                .filter(|s| !s.is_empty())
                .map(|s| {
                    let mut u = 0usize;
                    let mut end = s.len();
                    for (i, ch) in s.char_indices() {
                        if u + ch.len_utf16() > 512 {
                            end = i;
                            break;
                        }
                        u += ch.len_utf16();
                    }
                    s[..end].to_string()
                })
                .or_else(|| {
                    (lc_out == "eval_error" || eval_out == Some("rpc_error"))
                        .then(|| "eval:rpc_error_unspecified".to_string())
                });
            let mut e = vec![
                ("type".into(), CoreNode::Str("frame_lifecycle".into())),
                (
                    "schema".into(),
                    CoreNode::Str(LIVE_STATE_STREAM_FRAMES_SCHEMA.into()),
                ),
            ];
            if let Some(r) = &self.run_id {
                e.push(("runId".into(), CoreNode::Str(r.clone())));
            }
            e.push(("streamName".into(), CoreNode::Str(sn.clone())));
            e.push(("connectionEpoch".into(), CoreNode::Int(ce)));
            e.push(("seq".into(), CoreNode::Int(seq)));
            let target_block = match input.get("targetBlock") {
                Some(CoreNode::Null) => {
                    e.push(("targetBlock".into(), CoreNode::Null));
                    Some(None)
                }
                Some(v) => {
                    e.push(("targetBlock".into(), v.clone()));
                    Some(v.as_safe_i64())
                }
                None => None,
            };
            if let Some(pb) = input.get("parentBlock") {
                e.push(("parentBlock".into(), pb.clone()));
            }
            if let Some(pbh) = input.get("parentBlockHash") {
                match pbh {
                    CoreNode::Str(s) if !s.is_empty() => {
                        e.push(("parentBlockHash".into(), CoreNode::Str(s.to_lowercase())));
                    }
                    _ => e.push(("parentBlockHash".into(), CoreNode::Null)),
                }
            }
            e.push(("lifecycleOutcome".into(), CoreNode::Str(lc_out.to_string())));
            let rec_at = input
                .get("recordedAtMs")
                .cloned()
                .filter(|v| !matches!(v, CoreNode::Null))
                .unwrap_or(CoreNode::Int(self.now_ms));
            e.push(("recordedAtMs".into(), rec_at));
            if let Some(v) = input.get("receivedAtMs") {
                e.push(("receivedAtMs".into(), v.clone()));
            }
            if let Some(r) = norm_reason {
                e.push(("reason".into(), CoreNode::Str(r)));
            }
            if let Some(eo) = eval_out.filter(|s| !s.is_empty()) {
                e.push(("evalOutcome".into(), CoreNode::Str(eo.to_string())));
            }
            if let Some(em) = input
                .get("evalMs")
                .and_then(CoreNode::as_f64)
                .filter(|v| v.is_finite())
            {
                let rounded: f64 = js_to_fixed(em, 3).parse().unwrap_or(em);
                e.push(("evalMs".into(), CoreNode::Float(rounded)));
            }
            for k in ["preemptedBySeq", "coalescedBySeq"] {
                if let Some(v) = input.get(k) {
                    e.push((k.into(), v.clone()));
                }
            }
            for k in ["submissionId", "signalId"] {
                if let Some(s) = input
                    .get(k)
                    .and_then(CoreNode::as_str)
                    .filter(|s| !s.is_empty())
                {
                    e.push((k.into(), CoreNode::Str(s.to_string())));
                }
            }
            for k in ["wave", "revision"] {
                if let Some(v) = input.get(k) {
                    e.push((k.into(), v.clone()));
                }
            }
            if let Some(s) = input
                .get("disposition")
                .and_then(CoreNode::as_str)
                .filter(|s| !s.is_empty())
            {
                e.push(("disposition".into(), CoreNode::Str(s.to_string())));
            }
            if let Some(ww) = input.get("winningWave") {
                e.push(("winningWave".into(), ww.clone()));
            }
            for k in [
                "r2WitnessFunnel",
                "enumBreakdown",
                "recordingFacts",
                "builderResponse",
            ] {
                if let Some(v) = input.get(k).filter(|x| x.as_object().is_some()) {
                    e.push((k.into(), v.clone()));
                }
            }
            let mut line = serde_json::to_string(&CoreNode::Object(e)).unwrap_or_default();
            line.push('\n');
            let biz_key = JournalBusinessKey {
                run_id: self.run_id.clone(),
                stream_name: sn,
                connection_epoch: ce,
                seq,
                target_block,
            };
            let is_sub = lc_out == "submitted" || lc_out == "builder_response";
            let ok = self.enqueue_write(line, Some(biz_key), is_sub, false, false);
            if ok {
                self.recorded_lifecycle_events += 1;
            }
            ok
        }

        pub fn record_correlation_gap(
            &mut self,
            stream_name_in: &str,
            seq: i64,
            reason: &str,
            signal_id: Option<&str>,
            disposition: Option<&str>,
        ) {
            let t = js_trim(stream_name_in);
            let sn = if t.is_empty() { "bombora" } else { t }.to_string();
            let disp = disposition.unwrap_or("disposition");
            let sig_part = signal_id
                .filter(|s| !s.is_empty())
                .map(|s| {
                    let prefix: String = s.chars().take(10).collect();
                    format!(" signal={prefix}")
                })
                .unwrap_or_default();
            let msg = format!(
                "missing connectionEpoch on {disp} stream={sn} seq={seq}{sig_part} ({reason})"
            );
            let gap = RecordingGapRecord {
                reason: RecordingGapReason::MissingCorrelationEpoch,
                run_id: self.run_id.clone(),
                stream_name: Some(sn),
                segment_index: Some(self.current_segment_index),
                segment_path: Some(segment_path(
                    &self.file_path,
                    self.current_segment_index as f64,
                )),
                first_key: None,
                last_key: None,
                lost_count: 1,
                timestamp_ms: self.now_ms,
                error_message: Some(msg.clone()),
            };
            self.record_gap(gap);
            self.warnings.push(msg);
        }

        pub fn on_canonical_head(&mut self, head: &CoreNode) {
            if self.closed || self.pending_future.is_empty() {
                return;
            }
            if !head
                .get("hash")
                .and_then(CoreNode::as_str)
                .is_some_and(is_full_hash_64)
            {
                return;
            }
            let head_num = head
                .get("number")
                .and_then(CoreNode::as_safe_i64)
                .unwrap_or(0);
            let mut ready = Vec::new();
            let mut skipped = Vec::new();
            let keys = self.pending_future_order.clone();
            for k in keys {
                let Some(tb) = self.pending_future.get(&k).map(|b| b.target_block) else {
                    continue;
                };
                if tb <= head_num {
                    self.pending_future_order.retain(|x| x != &k);
                    if let Some(b) = self.pending_future.remove(&k) {
                        skipped.push(b);
                    }
                } else if tb == head_num + 1 {
                    self.pending_future_order.retain(|x| x != &k);
                    if let Some(b) = self.pending_future.remove(&k) {
                        ready.push(b);
                    }
                }
            }
            for b in ready {
                for snap in b.snaps {
                    self.enqueue_frame_with_parent(&b.stream_name, &snap, head);
                }
            }
            if self.rotate_segments {
                for b in skipped {
                    for snap in b.snaps {
                        self.enqueue_unparented_frame(
                            &b.stream_name,
                            &snap,
                            Some(head),
                            "future_block_head_skipped",
                        );
                    }
                }
            }
        }

        pub fn has_drainable_work(&self) -> bool {
            !self.queue.is_empty()
                || (!self.pending_gap_markers.is_empty() && !self.last_write_failed)
        }

        pub fn drain_one_batch_with<F>(&mut self, mut write_chunk: F)
        where
            F: FnMut(&str, &str) -> Result<(), String>,
        {
            if !self.has_drainable_work() {
                return;
            }
            if self.queue.is_empty()
                && !self.pending_gap_markers.is_empty()
                && !self.last_write_failed
            {
                let gaps = std::mem::take(&mut self.pending_gap_markers);
                for g in gaps {
                    let mut gn = gap_to_node(&g);
                    let mut e = vec![
                        ("type".into(), CoreNode::Str("recording_gap".into())),
                        (
                            "schema".into(),
                            CoreNode::Str(LIVE_STATE_STREAM_FRAMES_SCHEMA.into()),
                        ),
                    ];
                    if let CoreNode::Object(rest) = &mut gn {
                        e.append(rest);
                    }
                    let mut line = serde_json::to_string(&CoreNode::Object(e)).unwrap_or_default();
                    line.push('\n');
                    self.enqueue_write(line, None, false, true, false);
                }
                if self.queue.is_empty() {
                    return;
                }
            }
            let seg_idx = self.queue[0].segment_index;
            let mut batch = Vec::new();
            let mut batch_bytes = 0usize;
            while let Some(next) = self.queue.first() {
                if next.segment_index != seg_idx {
                    break;
                }
                if !batch.is_empty() && batch_bytes + next.byte_len > MAX_RECORDER_DRAIN_BATCH_BYTES
                {
                    break;
                }
                let item = self.queue.remove(0);
                batch_bytes += item.byte_len;
                batch.push(item);
            }
            self.queued_bytes = self.queued_bytes.saturating_sub(batch_bytes);
            let mut payload = String::with_capacity(batch_bytes);
            for it in &batch {
                payload.push_str(&it.payload);
            }
            let seg_path = segment_path(&self.file_path, seg_idx as f64);
            match write_chunk(&seg_path, &payload) {
                Ok(()) => {
                    self.bytes_written += batch_bytes;
                    self.last_write_failed = false;
                    for it in &batch {
                        if it.is_gap_marker {
                            self.recorded_gap_markers += 1;
                        }
                    }
                }
                Err(err_msg) => {
                    self.write_errors += 1;
                    self.last_write_failed = true;
                    let non_gap: Vec<&QueuedWrite> = batch
                        .iter()
                        .filter(|it| !it.is_gap_marker && !it.is_close_marker)
                        .collect();
                    if !non_gap.is_empty() {
                        let mut fk: Option<JournalBusinessKey> = None;
                        let mut lk: Option<JournalBusinessKey> = None;
                        for it in &non_gap {
                            if let Some(k) = &it.key {
                                if fk.is_none() {
                                    fk = Some(k.clone());
                                }
                                lk = Some(k.clone());
                            }
                        }
                        let sn = fk.as_ref().or(lk.as_ref()).map(|k| k.stream_name.clone());
                        let gap = RecordingGapRecord {
                            reason: RecordingGapReason::WriteError,
                            run_id: self.run_id.clone(),
                            stream_name: sn,
                            segment_index: Some(seg_idx),
                            segment_path: Some(seg_path.clone()),
                            first_key: fk,
                            last_key: lk,
                            lost_count: non_gap.len() as i64,
                            timestamp_ms: self.now_ms,
                            error_message: Some(err_msg.clone()),
                        };
                        self.record_gap(gap);
                        self.warnings.push(format!(
                            "frame recorder write error on {seg_path}: {err_msg}"
                        ));
                    }
                    self.errors.push(err_msg);
                }
            }
        }

        pub fn drain_with<F>(&mut self, mut write_chunk: F)
        where
            F: FnMut(&str, &str) -> Result<(), String>,
        {
            while self.has_drainable_work() {
                self.drain_one_batch_with(&mut write_chunk);
            }
        }

        pub fn close_with<F>(&mut self, mut write_chunk: F)
        where
            F: FnMut(&str, &str) -> Result<(), String>,
        {
            if self.rotate_segments && !self.pending_future.is_empty() {
                let keys = std::mem::take(&mut self.pending_future_order);
                for k in keys {
                    if let Some(b) = self.pending_future.remove(&k) {
                        for snap in b.snaps {
                            self.enqueue_unparented_frame(
                                &b.stream_name,
                                &snap,
                                None,
                                "future_block_unmatched_on_close",
                            );
                        }
                    }
                }
            }
            self.closed = true;
            self.pending_future.clear();
            self.pending_future_order.clear();
            self.drain_with(&mut write_chunk);
            let wrote_anything = self.recorded_frames > 0
                || self.recorded_lifecycle_events > 0
                || self.recorded_policies > 0
                || self.recorded_submitted_marks > 0;
            let is_clean = self.write_errors == 0
                && !self.last_write_failed
                && self.dropped_queue_full == 0
                && self.recording_gaps.is_empty();
            let should_emit = if self.g7_unclean_close_marker {
                wrote_anything && !self.last_write_failed
            } else {
                wrote_anything && is_clean
            };
            if should_emit {
                let mut e = vec![
                    ("type".into(), CoreNode::Str("recorder_close".into())),
                    (
                        "schema".into(),
                        CoreNode::Str(LIVE_STATE_STREAM_FRAMES_SCHEMA.into()),
                    ),
                ];
                if let Some(r) = &self.run_id {
                    e.push(("runId".into(), CoreNode::Str(r.clone())));
                }
                e.push((
                    "finalSegmentIndex".into(),
                    CoreNode::Int(self.current_segment_index),
                ));
                e.push(("recordedFrames".into(), CoreNode::Int(self.recorded_frames)));
                e.push((
                    "recordedUnparentedFrames".into(),
                    CoreNode::Int(self.recorded_unparented_frames),
                ));
                e.push((
                    "recordedSubmittedFrames".into(),
                    CoreNode::Int(self.recorded_submitted_frames),
                ));
                e.push((
                    "recordedSubmittedMarks".into(),
                    CoreNode::Int(self.recorded_submitted_marks),
                ));
                e.push((
                    "recordedLifecycleEvents".into(),
                    CoreNode::Int(self.recorded_lifecycle_events),
                ));
                e.push(("writeErrors".into(), CoreNode::Int(self.write_errors)));
                e.push((
                    "queueDropped".into(),
                    CoreNode::Int(self.dropped_queue_full),
                ));
                e.push(("clean".into(), CoreNode::Bool(is_clean)));
                e.push(("closedAtMs".into(), CoreNode::Int(self.now_ms)));
                let mut line = serde_json::to_string(&CoreNode::Object(e)).unwrap_or_default();
                line.push('\n');
                self.enqueue_write(line, None, false, false, true);
                self.drain_with(&mut write_chunk);
            }
        }

        pub fn metrics_node(&self) -> CoreNode {
            let buffered_future: usize = self.pending_future.values().map(|b| b.snaps.len()).sum();
            let mut e = vec![("filePath".into(), CoreNode::Str(self.file_path.clone()))];
            if let Some(r) = &self.run_id {
                e.push(("runId".into(), CoreNode::Str(r.clone())));
            }
            e.extend([
                (
                    "currentSegmentIndex".into(),
                    CoreNode::Int(self.current_segment_index),
                ),
                (
                    "segmentsRotated".into(),
                    CoreNode::Int(self.segments_rotated),
                ),
                ("recordedFrames".into(), CoreNode::Int(self.recorded_frames)),
                (
                    "recordedUnparentedFrames".into(),
                    CoreNode::Int(self.recorded_unparented_frames),
                ),
                (
                    "recordedSubmittedFrames".into(),
                    CoreNode::Int(self.recorded_submitted_frames),
                ),
                (
                    "recordedSubmittedMarks".into(),
                    CoreNode::Int(self.recorded_submitted_marks),
                ),
                (
                    "recordedLifecycleEvents".into(),
                    CoreNode::Int(self.recorded_lifecycle_events),
                ),
                (
                    "recordedPolicies".into(),
                    CoreNode::Int(self.recorded_policies),
                ),
                (
                    "recordedGapMarkers".into(),
                    CoreNode::Int(self.recorded_gap_markers),
                ),
                (
                    "bufferedFutureFrames".into(),
                    CoreNode::UInt(buffered_future as u64),
                ),
                (
                    "droppedDuplicate".into(),
                    CoreNode::Int(self.dropped_duplicate),
                ),
                (
                    "droppedBlockCap".into(),
                    CoreNode::Int(self.dropped_block_cap),
                ),
                (
                    "droppedByteCap".into(),
                    CoreNode::Int(self.dropped_byte_cap),
                ),
                (
                    "droppedSubmittedByteCap".into(),
                    CoreNode::Int(self.dropped_submitted_byte_cap),
                ),
                (
                    "droppedQueueFull".into(),
                    CoreNode::Int(self.dropped_queue_full),
                ),
                (
                    "droppedInvalidParent".into(),
                    CoreNode::Int(self.dropped_invalid_parent),
                ),
                (
                    "submittedBytesQueuedOrWritten".into(),
                    CoreNode::UInt(self.submitted_bytes_queued_or_written as u64),
                ),
                (
                    "bytesWritten".into(),
                    CoreNode::UInt(self.bytes_written as u64),
                ),
                ("writeErrors".into(), CoreNode::Int(self.write_errors)),
                (
                    "totalGapLostRecords".into(),
                    CoreNode::Int(self.total_gap_lost_records),
                ),
                (
                    "hasRecordingGaps".into(),
                    CoreNode::Bool(!self.recording_gaps.is_empty()),
                ),
                (
                    "incompleteRanges".into(),
                    CoreNode::Array(self.recording_gaps.iter().map(gap_to_node).collect()),
                ),
                (
                    "queuedItems".into(),
                    CoreNode::UInt(self.queue.len() as u64),
                ),
                (
                    "queuedBytes".into(),
                    CoreNode::UInt(self.queued_bytes as u64),
                ),
                ("closed".into(), CoreNode::Bool(self.closed)),
            ]);
            CoreNode::Object(e)
        }
    }
}

pub mod disk_writer {
    use super::core::{
        self, CoreNode, DualPoolAdmission, DualPoolRetentionConfig, DualPoolRetentionState,
        JournalBusinessKey, JournalStreamParser, ParsedJournalOutput, RecordingGapReason,
        RecordingGapRecord, StreamParserOptions, LIVE_STATE_STREAM_FRAMES_SCHEMA,
    };
    use crate::state_stream_codec::{StreamFrameSnapshot, StreamKeepaliveEvent};
    use serde::{Deserialize, Serialize};
    use std::collections::HashSet;
    use std::fs::{self, File, OpenOptions};
    use std::io::{self, BufReader, BufWriter, Read, Write};
    use std::path::{Component, Path, PathBuf};
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::{mpsc, Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard};
    use std::thread::{self, JoinHandle};
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    pub const DEFAULT_DISK_MAX_SEGMENT_BYTES: u64 = 32 * 1024 * 1024;
    pub const MIN_DISK_SEGMENT_BYTES: u64 = 1024;
    pub(crate) const DEFAULT_JOURNAL_CHANNEL_CAP: usize = 4_096;
    pub(crate) const DEFAULT_STDOUT_LOG_CHANNEL_CAP: usize = 256;
    const WRITER_BUF_CAPACITY: usize = 256 * 1024;
    const READER_BUF_CAPACITY: usize = 256 * 1024;
    const MAX_IN_MEMORY_GAPS: usize = 1_024;
    const MAX_PENDING_GAPS: usize = 256;

    #[inline]
    fn lock_ok<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
        m.lock().unwrap_or_else(|e| e.into_inner())
    }
    #[inline]
    fn read_ok<T>(rw: &RwLock<T>) -> RwLockReadGuard<'_, T> {
        rw.read().unwrap_or_else(|e| e.into_inner())
    }
    #[inline]
    fn write_ok<T>(rw: &RwLock<T>) -> RwLockWriteGuard<'_, T> {
        rw.write().unwrap_or_else(|e| e.into_inner())
    }

    pub fn system_now_unix_ms() -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    }

    #[cfg(unix)]
    fn set_private_dir_mode(path: &Path) -> io::Result<()> {
        use std::os::unix::fs::PermissionsExt;
        match fs::set_permissions(path, fs::Permissions::from_mode(0o700)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == io::ErrorKind::PermissionDenied => Ok(()),
            Err(e) => Err(e),
        }
    }

    #[cfg(not(unix))]
    fn set_private_dir_mode(_path: &Path) -> io::Result<()> {
        Ok(())
    }

    #[cfg(unix)]
    fn open_private_append_file(path: &Path) -> io::Result<File> {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        if let Ok(meta) = fs::symlink_metadata(path) {
            if meta.file_type().is_symlink() {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    format!("refusing to write through symlink: {}", path.display()),
                ));
            }
        }
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(path)?;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
        Ok(file)
    }

    #[cfg(not(unix))]
    fn open_private_append_file(path: &Path) -> io::Result<File> {
        if let Ok(meta) = fs::symlink_metadata(path) {
            if meta.file_type().is_symlink() {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    format!("refusing to write through symlink: {}", path.display()),
                ));
            }
        }
        OpenOptions::new().create(true).append(true).open(path)
    }

    /// Computes exact segment path (`0` -> base, `i >= 1` -> `<stem>.{:04}.jsonl`).
    pub fn state_stream_segment_path(base: &Path, segment_index: u32) -> PathBuf {
        let base_str = base.to_string_lossy();
        PathBuf::from(core::segment_path(&base_str, f64::from(segment_index)))
    }

    /// Discovers segment 0 and all rotated sibling segments (`<stem>.NNNN+.jsonl`) in ascending
    /// numeric order, strictly ignoring symlinks and non-files.
    pub fn discover_journal_segments(first_segment_path: &Path) -> io::Result<Vec<(u32, PathBuf)>> {
        let dir = first_segment_path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let base_name = first_segment_path
            .file_name()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid journal path"))?
            .to_string_lossy()
            .into_owned();
        if !dir.exists() {
            return Ok(Vec::new());
        }
        let mut found: Vec<(u32, PathBuf)> = Vec::new();
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(idx) = core::parse_segment_index_from_filename(&base_name, &name) else {
                continue;
            };
            let full = entry.path();
            let Ok(meta) = fs::symlink_metadata(&full) else {
                continue;
            };
            if !meta.file_type().is_file() || meta.file_type().is_symlink() {
                continue;
            }
            found.push((idx, full));
        }
        found.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
        Ok(found)
    }

    /// Streams all discovered segments back through `core::JournalStreamParser` with continuity
    /// checks and bounded-memory 256 KiB chunked reads.
    pub fn read_journal_segments(
        base_path: &Path,
        opts: StreamParserOptions,
        now_ms: i64,
    ) -> io::Result<ParsedJournalOutput> {
        let segments = discover_journal_segments(base_path)?;
        let mut parser = JournalStreamParser::new(opts, now_ms);
        let continuity: Vec<(i64, Option<String>)> = segments
            .iter()
            .map(|(idx, p)| (i64::from(*idx), Some(p.to_string_lossy().into_owned())))
            .collect();
        parser.check_segment_continuity(&continuity);
        let mut buf = vec![0u8; READER_BUF_CAPACITY];
        for (idx, seg_path) in segments {
            let path_str = seg_path.to_string_lossy().into_owned();
            parser.begin_segment(Some(path_str), Some(i64::from(idx)));
            let file = File::open(&seg_path)?;
            let mut reader = BufReader::with_capacity(READER_BUF_CAPACITY, file);
            loop {
                let n = reader.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                parser.feed_bytes_chunk(&buf[..n]);
            }
            parser.end_segment(false);
        }
        Ok(parser.finalize())
    }

    /// `P0-D5`: Lexically normalizes `raw` and canonicalizes the deepest existing ancestor so
    /// symlinks inside or under `authorized_run_dir` can NEVER escape containment even before
    /// the leaf file is created.
    pub fn resolve_path_lexical_and_canonical(raw: &Path) -> Result<PathBuf, String> {
        let abs = if raw.is_absolute() {
            raw.to_path_buf()
        } else {
            std::env::current_dir()
                .map_err(|e| format!("failed to resolve current directory: {e}"))?
                .join(raw)
        };
        let mut normalized = PathBuf::new();
        for comp in abs.components() {
            match comp {
                Component::RootDir => normalized.push(comp.as_os_str()),
                Component::Prefix(p) => normalized.push(p.as_os_str()),
                Component::CurDir => {}
                Component::ParentDir => {
                    if !normalized.pop() {
                        return Err(format!(
                            "journal path escapes filesystem root: {}",
                            raw.display()
                        ));
                    }
                }
                Component::Normal(seg) => normalized.push(seg),
            }
        }
        let mut cur = normalized.as_path();
        let mut tail: Vec<std::ffi::OsString> = Vec::new();
        loop {
            if fs::symlink_metadata(cur).is_ok() {
                let mut canon = fs::canonicalize(cur)
                    .map_err(|e| format!("failed to canonicalize {}: {e}", cur.display()))?;
                for seg in tail.into_iter().rev() {
                    canon.push(seg);
                }
                return Ok(canon);
            }
            match cur.file_name() {
                Some(name) => {
                    tail.push(name.to_os_string());
                    match cur.parent() {
                        Some(p) => cur = p,
                        None => return Ok(normalized),
                    }
                }
                None => return Ok(normalized),
            }
        }
    }

    /// `P0-D5`: Verifies `file_path` resolves strictly INSIDE `authorized_run_dir` (rejects
    /// parent escapes, symlinks escaping the dir, and leaf symlinks).
    pub fn validate_authorized_run_dir_boundary(
        file_path: &Path,
        authorized_run_dir: &Path,
    ) -> Result<PathBuf, String> {
        if let Ok(meta) = fs::symlink_metadata(file_path) {
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "journal filePath '{}' is a symlink (refused by authorizedRunDir lock)",
                    file_path.display()
                ));
            }
        }
        let canon_auth = resolve_path_lexical_and_canonical(authorized_run_dir)?;
        let canon_file = resolve_path_lexical_and_canonical(file_path)?;
        if canon_file == canon_auth || !canon_file.starts_with(&canon_auth) {
            return Err(format!(
                "journal filePath '{}' escapes authorizedRunDir '{}'",
                file_path.display(),
                authorized_run_dir.display()
            ));
        }
        Ok(canon_file)
    }

    /// Injectable segment sink trait: production uses single-handle `FileSegmentSink`; fault
    /// injection tests supply deterministic `ENOSPC` / error sinks.
    pub trait JournalSegmentSink: Send {
        fn open_segment(&mut self, path: &Path) -> io::Result<()>;
        fn write_record(&mut self, bytes: &[u8]) -> io::Result<()>;
        fn flush_segment(&mut self) -> io::Result<()>;
    }

    /// Production single-handle buffered file sink enforcing `0700` dir & `0600` file permissions.
    pub struct FileSegmentSink {
        dir_ready: bool,
        writer: Option<BufWriter<File>>,
        active_path: Option<PathBuf>,
    }

    impl FileSegmentSink {
        pub fn new() -> Self {
            Self {
                dir_ready: false,
                writer: None,
                active_path: None,
            }
        }
    }

    impl Default for FileSegmentSink {
        fn default() -> Self {
            Self::new()
        }
    }

    impl JournalSegmentSink for FileSegmentSink {
        fn open_segment(&mut self, path: &Path) -> io::Result<()> {
            if let Some(mut prev) = self.writer.take() {
                prev.flush()?;
            }
            if !self.dir_ready {
                if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
                    fs::create_dir_all(parent)?;
                    set_private_dir_mode(parent)?;
                }
                self.dir_ready = true;
            }
            let file = open_private_append_file(path)?;
            self.writer = Some(BufWriter::with_capacity(WRITER_BUF_CAPACITY, file));
            self.active_path = Some(path.to_path_buf());
            Ok(())
        }

        fn write_record(&mut self, bytes: &[u8]) -> io::Result<()> {
            let writer = self.writer.as_mut().ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::NotConnected,
                    "journal segment handle not open",
                )
            })?;
            writer.write_all(bytes)
        }

        fn flush_segment(&mut self) -> io::Result<()> {
            if let Some(writer) = self.writer.as_mut() {
                writer.flush()?;
            }
            Ok(())
        }
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum DiskRecordKind {
        Policy,
        StreamConnectivity,
        FrameKeepalive,
        Frame,
        UnparentedFrame,
        SubmittedFrame,
        FrameLifecycle,
        FrameSubmittedMark,
        RecordingGap,
        RecorderClose,
    }

    fn classify_record_node(node: &CoreNode) -> Result<DiskRecordKind, String> {
        let rec_type = node
            .get("type")
            .and_then(CoreNode::as_str)
            .ok_or_else(|| "journal record missing string `type` field".to_string())?;
        match rec_type {
            "policy" => Ok(DiskRecordKind::Policy),
            "stream_connectivity" => Ok(DiskRecordKind::StreamConnectivity),
            "frame_keepalive" => Ok(DiskRecordKind::FrameKeepalive),
            "frame" => {
                if node
                    .get("unparentedReason")
                    .and_then(CoreNode::as_str)
                    .is_some_and(|s| !core::js_trim(s).is_empty())
                {
                    Ok(DiskRecordKind::UnparentedFrame)
                } else if node.get("submitted").and_then(CoreNode::as_bool) == Some(true)
                    || node
                        .get("frame")
                        .and_then(|f| f.get("submitted"))
                        .and_then(CoreNode::as_bool)
                        == Some(true)
                {
                    Ok(DiskRecordKind::SubmittedFrame)
                } else {
                    Ok(DiskRecordKind::Frame)
                }
            }
            "frame_lifecycle" => Ok(DiskRecordKind::FrameLifecycle),
            "frame_submitted_mark" => Ok(DiskRecordKind::FrameSubmittedMark),
            "recording_gap" | "correlation_gap" => Ok(DiskRecordKind::RecordingGap),
            "recorder_close" => Ok(DiskRecordKind::RecorderClose),
            other => Err(format!("unsupported journal record type: {other}")),
        }
    }

    fn extract_business_key(
        node: &CoreNode,
        fallback_run_id: Option<&str>,
    ) -> Option<JournalBusinessKey> {
        let frame = node.get("frame").filter(|f| f.as_object().is_some());
        let stream_name = node
            .get("streamName")
            .and_then(CoreNode::as_str)
            .or_else(|| {
                frame
                    .and_then(|f| f.get("streamName"))
                    .and_then(CoreNode::as_str)
            })
            .map(core::js_trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)?;
        let seq = node
            .get("seq")
            .or_else(|| frame.and_then(|f| f.get("seq")))
            .and_then(CoreNode::as_safe_i64)?;
        let connection_epoch = node
            .get("connectionEpoch")
            .or_else(|| frame.and_then(|f| f.get("connectionEpoch")))
            .and_then(CoreNode::as_safe_i64)
            .filter(|&e| e >= 0)
            .unwrap_or(1);
        let target_block = node
            .get("targetBlock")
            .or_else(|| frame.and_then(|f| f.get("targetBlock")))
            .and_then(CoreNode::as_safe_i64)
            .map(Some);
        let run_id = node
            .get("runId")
            .and_then(CoreNode::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| fallback_run_id.map(str::to_string));
        Some(JournalBusinessKey {
            run_id,
            stream_name,
            connection_epoch,
            seq,
            target_block,
        })
    }

    #[derive(Debug, Clone)]
    pub struct JournalDiskWriterConfig {
        pub file_path: PathBuf,
        pub authorized_run_dir: Option<PathBuf>,
        pub run_id: Option<String>,
        pub max_segment_bytes: u64,
        pub retention: DualPoolRetentionConfig,
    }

    impl JournalDiskWriterConfig {
        pub fn new(file_path: PathBuf, authorized_run_dir: PathBuf) -> Self {
            Self {
                file_path,
                authorized_run_dir: Some(authorized_run_dir),
                run_id: None,
                max_segment_bytes: DEFAULT_DISK_MAX_SEGMENT_BYTES,
                retention: DualPoolRetentionConfig::default(),
            }
        }
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct DiskWriterMetrics {
        pub file_path: PathBuf,
        pub current_segment_index: u32,
        pub segments_rotated: u32,
        pub queued: usize,
        pub queued_bytes: usize,
        pub ordinary_queued: usize,
        pub ordinary_queued_bytes: usize,
        pub submitted_queued: usize,
        pub submitted_queued_bytes: usize,
        pub dropped: u64,
        pub submitted_dropped: u64,
        pub outer_dropped: u64,
        pub outer_gap_ranges: Vec<RecordingGapRecord>,
        pub recorded_frames: u64,
        pub recorded_unparented_frames: u64,
        pub recorded_submitted_frames: u64,
        pub recorded_submitted_marks: u64,
        pub recorded_lifecycle_events: u64,
        pub recorded_keepalives: u64,
        pub recorded_connectivity: u64,
        pub recorded_policies: u64,
        pub recorded_gap_markers: u64,
        pub bytes_written: u64,
        pub write_errors: u64,
        pub has_any_gap: bool,
        pub last_write_failed: bool,
        pub wrote_close_marker: bool,
        pub closed: bool,
    }

    struct DiskQueuedItem {
        kind: DiskRecordKind,
        payload: Vec<u8>,
        is_submitted: bool,
        is_meta: bool,
        key: Option<JournalBusinessKey>,
    }

    /// Pure-Rust single-handle disk journal writer with:
    /// - `0600` file permissions & `0700` dir permissions;
    /// - `.0001.jsonl` (4+ digit) segment rotation;
    /// - `authorized_run_dir` canonical path containment lock (`P0-D5`);
    /// - Dedicated `32 MiB` ordinary / `64 MiB` submitted dual-pool backpressure (`P0-D3`);
    /// - Exact `G7` close truth table (`wrote_anything && !last_write_failed` -> `recorder_close`
    ///   with `clean: !had_gap`; omit ONLY when `last_write_failed == true`).
    pub struct JournalDiskWriter {
        base_path: PathBuf,
        authorized_run_dir: Option<PathBuf>,
        run_id: Option<String>,
        max_segment_bytes: u64,
        sink: Box<dyn JournalSegmentSink>,
        retention: DualPoolRetentionState,
        queue: Vec<DiskQueuedItem>,
        recording_gaps: Vec<RecordingGapRecord>,
        pending_gaps: Vec<RecordingGapRecord>,
        segment_open: bool,
        current_segment_index: u32,
        segments_rotated: u32,
        current_segment_bytes: u64,
        recorded_frames: u64,
        recorded_unparented_frames: u64,
        recorded_submitted_frames: u64,
        recorded_submitted_marks: u64,
        recorded_lifecycle_events: u64,
        recorded_keepalives: u64,
        recorded_connectivity: u64,
        recorded_policies: u64,
        recorded_gap_markers: u64,
        bytes_written: u64,
        write_errors: u64,
        outer_dropped: u64,
        outer_gap_ranges: Vec<RecordingGapRecord>,
        has_any_gap: bool,
        last_write_failed: bool,
        wrote_close_marker: bool,
        closed: bool,
    }

    impl JournalDiskWriter {
        pub fn open(config: JournalDiskWriterConfig) -> Result<Self, String> {
            Self::open_with_sink(config, Box::new(FileSegmentSink::new()))
        }

        pub fn open_with_sink(
            config: JournalDiskWriterConfig,
            sink: Box<dyn JournalSegmentSink>,
        ) -> Result<Self, String> {
            let base_path = if let Some(auth_dir) = &config.authorized_run_dir {
                validate_authorized_run_dir_boundary(&config.file_path, auth_dir)?
            } else {
                resolve_path_lexical_and_canonical(&config.file_path)?
            };
            let max_segment_bytes = config.max_segment_bytes.max(MIN_DISK_SEGMENT_BYTES);
            let run_id = config
                .run_id
                .as_deref()
                .map(core::js_trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            Ok(Self {
                base_path,
                authorized_run_dir: config.authorized_run_dir,
                run_id,
                max_segment_bytes,
                sink,
                retention: DualPoolRetentionState::new(config.retention),
                queue: Vec::new(),
                recording_gaps: Vec::new(),
                pending_gaps: Vec::new(),
                segment_open: false,
                current_segment_index: 0,
                segments_rotated: 0,
                current_segment_bytes: 0,
                recorded_frames: 0,
                recorded_unparented_frames: 0,
                recorded_submitted_frames: 0,
                recorded_submitted_marks: 0,
                recorded_lifecycle_events: 0,
                recorded_keepalives: 0,
                recorded_connectivity: 0,
                recorded_policies: 0,
                recorded_gap_markers: 0,
                bytes_written: 0,
                write_errors: 0,
                outer_dropped: 0,
                outer_gap_ranges: Vec::new(),
                has_any_gap: false,
                last_write_failed: false,
                wrote_close_marker: false,
                closed: false,
            })
        }

        pub fn base_path(&self) -> &Path {
            &self.base_path
        }

        pub fn recording_gaps(&self) -> &[RecordingGapRecord] {
            &self.recording_gaps
        }

        fn push_gap(&mut self, gap: RecordingGapRecord) {
            self.has_any_gap = true;
            if self.recording_gaps.len() >= MAX_IN_MEMORY_GAPS {
                self.recording_gaps.remove(0);
            }
            self.recording_gaps.push(gap.clone());
            if self.pending_gaps.len() < MAX_PENDING_GAPS {
                self.pending_gaps.push(gap);
            }
        }

        /// Records drops that occurred in the outer producer -> actor bounded channel (`P0-15`)
        /// so completeness metrics, emitted `recording_gap` markers, and `recorder_close.clean`
        /// all reflect outer-queue loss with zero silent drops.
        pub fn record_external_queue_drops(
            &mut self,
            dropped_count: u64,
            gaps: Vec<RecordingGapRecord>,
        ) {
            if dropped_count == 0 && gaps.is_empty() {
                return;
            }
            self.outer_dropped = self.outer_dropped.saturating_add(dropped_count);
            self.has_any_gap = true;
            for gap in gaps {
                if self.outer_gap_ranges.len() >= MAX_IN_MEMORY_GAPS {
                    self.outer_gap_ranges.remove(0);
                }
                self.outer_gap_ranges.push(gap.clone());
                self.push_gap(gap);
            }
        }

        /// Enqueues a journal record into the dual-pool bounded queue (scrubbing sensitive fields,
        /// rejecting illegal record types like `dynamic_rfq_executions`, and enforcing dedicated
        /// ordinary vs submitted pool quotas).
        pub fn enqueue_record(&mut self, record: &CoreNode, now_ms: i64) -> Result<bool, String> {
            if self.closed {
                return Ok(false);
            }
            let kind = classify_record_node(record)?;
            let mut sanitized = record.clone();
            core::scrub_sensitive_node(&mut sanitized);
            let is_submitted = matches!(
                kind,
                DiskRecordKind::SubmittedFrame | DiskRecordKind::FrameSubmittedMark
            ) || (kind == DiskRecordKind::FrameLifecycle
                && matches!(
                    sanitized.get("lifecycleOutcome").and_then(CoreNode::as_str),
                    Some("submitted" | "builder_response")
                ));
            let is_meta = matches!(
                kind,
                DiskRecordKind::RecordingGap | DiskRecordKind::RecorderClose
            );
            let key = extract_business_key(&sanitized, self.run_id.as_deref());
            let mut bytes = serde_json::to_vec(&sanitized)
                .map_err(|e| format!("failed to serialize journal record: {e}"))?;
            bytes.push(b'\n');
            match self.retention.try_admit(is_submitted, is_meta, bytes.len()) {
                DualPoolAdmission::Admitted => {
                    self.queue.push(DiskQueuedItem {
                        kind,
                        payload: bytes,
                        is_submitted,
                        is_meta,
                        key,
                    });
                    Ok(true)
                }
                DualPoolAdmission::RejectedOrdinaryPoolFull
                | DualPoolAdmission::RejectedSubmittedPoolFull => {
                    let pool_name = if is_submitted {
                        "submitted"
                    } else {
                        "ordinary"
                    };
                    let seg_path =
                        state_stream_segment_path(&self.base_path, self.current_segment_index);
                    self.push_gap(RecordingGapRecord {
                        reason: RecordingGapReason::QueueFull,
                        run_id: self.run_id.clone(),
                        stream_name: key.as_ref().map(|k| k.stream_name.clone()),
                        segment_index: Some(i64::from(self.current_segment_index)),
                        segment_path: Some(seg_path.to_string_lossy().into_owned()),
                        first_key: key.clone(),
                        last_key: key,
                        lost_count: 1,
                        timestamp_ms: now_ms,
                        error_message: Some(format!(
                            "{pool_name} recording pool full (queued={}, queuedBytes={})",
                            self.retention.total_queued_items(),
                            self.retention.total_queued_bytes()
                        )),
                    });
                    Ok(false)
                }
            }
        }

        fn ensure_segment_open(&mut self, byte_len: u64, is_close_marker: bool) -> io::Result<()> {
            if self.segment_open
                && !is_close_marker
                && self.current_segment_bytes > 0
                && self.current_segment_bytes.saturating_add(byte_len) > self.max_segment_bytes
            {
                self.sink.flush_segment()?;
                self.current_segment_index = self.current_segment_index.saturating_add(1);
                self.segments_rotated = self.segments_rotated.saturating_add(1);
                self.current_segment_bytes = 0;
                self.segment_open = false;
            }
            if !self.segment_open {
                let seg_path =
                    state_stream_segment_path(&self.base_path, self.current_segment_index);
                if let Some(auth_dir) = &self.authorized_run_dir {
                    validate_authorized_run_dir_boundary(&seg_path, auth_dir)
                        .map_err(|msg| io::Error::new(io::ErrorKind::PermissionDenied, msg))?;
                }
                self.sink.open_segment(&seg_path)?;
                self.segment_open = true;
            }
            Ok(())
        }

        fn write_one_item(&mut self, item: &DiskQueuedItem) -> io::Result<()> {
            let is_close = item.kind == DiskRecordKind::RecorderClose;
            let len = item.payload.len() as u64;
            self.ensure_segment_open(len, is_close)?;
            self.sink.write_record(&item.payload)?;
            self.current_segment_bytes = self.current_segment_bytes.saturating_add(len);
            self.bytes_written = self.bytes_written.saturating_add(len);
            match item.kind {
                DiskRecordKind::Policy => self.recorded_policies += 1,
                DiskRecordKind::StreamConnectivity => self.recorded_connectivity += 1,
                DiskRecordKind::FrameKeepalive => self.recorded_keepalives += 1,
                DiskRecordKind::Frame => self.recorded_frames += 1,
                DiskRecordKind::UnparentedFrame => {
                    self.recorded_frames += 1;
                    self.recorded_unparented_frames += 1;
                }
                DiskRecordKind::SubmittedFrame => {
                    self.recorded_frames += 1;
                    self.recorded_submitted_frames += 1;
                }
                DiskRecordKind::FrameLifecycle => self.recorded_lifecycle_events += 1,
                DiskRecordKind::FrameSubmittedMark => self.recorded_submitted_marks += 1,
                DiskRecordKind::RecordingGap => {
                    self.recorded_gap_markers += 1;
                    self.has_any_gap = true;
                }
                DiskRecordKind::RecorderClose => self.wrote_close_marker = true,
            }
            Ok(())
        }

        fn build_gap_item(gap: &RecordingGapRecord) -> Option<DiskQueuedItem> {
            let mut gn = core::gap_to_node(gap);
            let mut e = vec![
                ("type".into(), CoreNode::Str("recording_gap".into())),
                (
                    "schema".into(),
                    CoreNode::Str(LIVE_STATE_STREAM_FRAMES_SCHEMA.into()),
                ),
            ];
            if let CoreNode::Object(rest) = &mut gn {
                e.append(rest);
            }
            let mut bytes = serde_json::to_vec(&CoreNode::Object(e)).ok()?;
            bytes.push(b'\n');
            Some(DiskQueuedItem {
                kind: DiskRecordKind::RecordingGap,
                payload: bytes,
                is_submitted: false,
                is_meta: true,
                key: None,
            })
        }

        /// Flushes all queued records and any recovered `recording_gap` markers to disk.
        /// Never panics or throws into the trading path on I/O error: records explicit
        /// `write_error` gaps and updates `last_write_failed`.
        pub fn flush(&mut self, now_ms: i64) {
            let items = std::mem::take(&mut self.queue);
            for item in items {
                self.retention
                    .on_dequeued(item.is_submitted, item.is_meta, item.payload.len());
                if !self.last_write_failed && !self.pending_gaps.is_empty() {
                    let recovered = std::mem::take(&mut self.pending_gaps);
                    for g in recovered {
                        if let Some(gi) = Self::build_gap_item(&g) {
                            if self.write_one_item(&gi).is_err() {
                                self.write_errors += 1;
                                self.last_write_failed = true;
                                self.has_any_gap = true;
                                break;
                            }
                        }
                    }
                }
                match self.write_one_item(&item) {
                    Ok(()) => {
                        self.last_write_failed = false;
                    }
                    Err(e) => {
                        self.write_errors += 1;
                        self.last_write_failed = true;
                        if !item.is_meta {
                            let seg_path = state_stream_segment_path(
                                &self.base_path,
                                self.current_segment_index,
                            );
                            self.push_gap(RecordingGapRecord {
                                reason: RecordingGapReason::WriteError,
                                run_id: self.run_id.clone(),
                                stream_name: item.key.as_ref().map(|k| k.stream_name.clone()),
                                segment_index: Some(i64::from(self.current_segment_index)),
                                segment_path: Some(seg_path.to_string_lossy().into_owned()),
                                first_key: item.key.clone(),
                                last_key: item.key,
                                lost_count: 1,
                                timestamp_ms: now_ms,
                                error_message: Some(e.to_string()),
                            });
                        }
                    }
                }
            }
            if !self.last_write_failed && !self.pending_gaps.is_empty() {
                let recovered = std::mem::take(&mut self.pending_gaps);
                for g in recovered {
                    if let Some(gi) = Self::build_gap_item(&g) {
                        if self.write_one_item(&gi).is_err() {
                            self.write_errors += 1;
                            self.last_write_failed = true;
                            self.has_any_gap = true;
                            break;
                        }
                    }
                }
            }
            if self.segment_open && !self.last_write_failed && self.sink.flush_segment().is_err() {
                self.write_errors += 1;
                self.last_write_failed = true;
                self.has_any_gap = true;
            }
        }

        /// Applies exact `G7` close semantics:
        /// - Flushes pending records and recovered gap markers;
        /// - Whenever `wrote_anything && !last_write_failed`, writes `recorder_close`
        ///   (`clean: true` if 0 gaps/drops/errors, `clean: false` if any gaps occurred);
        /// - Omits `recorder_close` ONLY when `last_write_failed == true` (e.g., final `ENOSPC`).
        pub fn close(&mut self, now_ms: i64) -> DiskWriterMetrics {
            if self.closed {
                return self.metrics();
            }
            self.flush(now_ms);
            let wrote_anything = self.recorded_frames > 0
                || self.recorded_lifecycle_events > 0
                || self.recorded_policies > 0
                || self.recorded_submitted_marks > 0
                || self.recorded_keepalives > 0
                || self.recorded_connectivity > 0
                || self.recorded_gap_markers > 0;
            if wrote_anything && !self.last_write_failed {
                let total_dropped = self
                    .retention
                    .counters
                    .ordinary_dropped
                    .saturating_add(self.retention.counters.submitted_dropped)
                    .saturating_add(self.outer_dropped);
                let had_gap = self.write_errors > 0
                    || total_dropped > 0
                    || self.recorded_gap_markers > 0
                    || self.has_any_gap;
                let mut e = vec![
                    ("type".into(), CoreNode::Str("recorder_close".into())),
                    (
                        "schema".into(),
                        CoreNode::Str(LIVE_STATE_STREAM_FRAMES_SCHEMA.into()),
                    ),
                ];
                if let Some(r) = &self.run_id {
                    e.push(("runId".into(), CoreNode::Str(r.clone())));
                }
                e.extend([
                    (
                        "finalSegmentIndex".into(),
                        CoreNode::UInt(u64::from(self.current_segment_index)),
                    ),
                    (
                        "recordedFrames".into(),
                        CoreNode::UInt(self.recorded_frames),
                    ),
                    (
                        "recordedUnparentedFrames".into(),
                        CoreNode::UInt(self.recorded_unparented_frames),
                    ),
                    (
                        "recordedSubmittedFrames".into(),
                        CoreNode::UInt(self.recorded_submitted_frames),
                    ),
                    (
                        "recordedSubmittedMarks".into(),
                        CoreNode::UInt(self.recorded_submitted_marks),
                    ),
                    (
                        "recordedLifecycleEvents".into(),
                        CoreNode::UInt(self.recorded_lifecycle_events),
                    ),
                    ("writeErrors".into(), CoreNode::UInt(self.write_errors)),
                    ("queueDropped".into(), CoreNode::UInt(total_dropped)),
                    ("clean".into(), CoreNode::Bool(!had_gap)),
                    ("closedAtMs".into(), CoreNode::Int(now_ms)),
                ]);
                if let Ok(mut bytes) = serde_json::to_vec(&CoreNode::Object(e)) {
                    bytes.push(b'\n');
                    let close_item = DiskQueuedItem {
                        kind: DiskRecordKind::RecorderClose,
                        payload: bytes,
                        is_submitted: false,
                        is_meta: true,
                        key: None,
                    };
                    let res = self
                        .write_one_item(&close_item)
                        .and_then(|()| self.sink.flush_segment());
                    if res.is_err() {
                        self.write_errors += 1;
                        self.last_write_failed = true;
                        self.has_any_gap = true;
                        self.wrote_close_marker = false;
                    }
                }
            }
            self.closed = true;
            self.metrics()
        }

        pub fn metrics(&self) -> DiskWriterMetrics {
            let c = self.retention.counters;
            DiskWriterMetrics {
                file_path: self.base_path.clone(),
                current_segment_index: self.current_segment_index,
                segments_rotated: self.segments_rotated,
                queued: self.retention.total_queued_items(),
                queued_bytes: self.retention.total_queued_bytes(),
                ordinary_queued: c.ordinary_queued_items,
                ordinary_queued_bytes: c.ordinary_queued_bytes,
                submitted_queued: c.submitted_queued_items,
                submitted_queued_bytes: c.submitted_queued_bytes,
                dropped: c.ordinary_dropped.saturating_add(self.outer_dropped),
                submitted_dropped: c.submitted_dropped,
                outer_dropped: self.outer_dropped,
                outer_gap_ranges: self.outer_gap_ranges.clone(),
                recorded_frames: self.recorded_frames,
                recorded_unparented_frames: self.recorded_unparented_frames,
                recorded_submitted_frames: self.recorded_submitted_frames,
                recorded_submitted_marks: self.recorded_submitted_marks,
                recorded_lifecycle_events: self.recorded_lifecycle_events,
                recorded_keepalives: self.recorded_keepalives,
                recorded_connectivity: self.recorded_connectivity,
                recorded_policies: self.recorded_policies,
                recorded_gap_markers: self.recorded_gap_markers,
                bytes_written: self.bytes_written,
                write_errors: self.write_errors,
                has_any_gap: self.has_any_gap || self.outer_dropped > 0,
                last_write_failed: self.last_write_failed,
                wrote_close_marker: self.wrote_close_marker,
                closed: self.closed,
            }
        }
    }

    // ---- Async Single-Owner Journal Actor (`P0-15`) & Bounded Stdout Logger (`P0-16`) ----------

    enum JournalCmd {
        Enqueue(CoreNode, i64),
        Flush(u64, Vec<RecordingGapRecord>, mpsc::SyncSender<()>),
        Metrics(
            u64,
            Vec<RecordingGapRecord>,
            mpsc::SyncSender<DiskWriterMetrics>,
        ),
        Close(
            i64,
            u64,
            Vec<RecordingGapRecord>,
            mpsc::SyncSender<DiskWriterMetrics>,
        ),
    }

    #[derive(Default)]
    struct JournalTrackers {
        written_frames: HashSet<(String, u64, u64)>,
        terminal_lifecycles: HashSet<(String, u64, u64)>,
        submitted_marks: HashSet<(String, u64, u64, String)>,
    }

    #[derive(Default)]
    struct OuterDropState {
        run_id: Option<String>,
        total_dropped: u64,
        pending_dropped: u64,
        all_gaps: Vec<RecordingGapRecord>,
        pending_gaps: Vec<RecordingGapRecord>,
    }

    impl OuterDropState {
        fn push_coalesced(list: &mut Vec<RecordingGapRecord>, cap: usize, gap: RecordingGapRecord) {
            if let Some(last) = list.last_mut() {
                if last.reason == gap.reason
                    && last.stream_name == gap.stream_name
                    && last.error_message == gap.error_message
                {
                    if let Some(lk) = gap.last_key {
                        last.last_key = Some(lk);
                    }
                    last.lost_count = last.lost_count.saturating_add(gap.lost_count);
                    last.timestamp_ms = gap.timestamp_ms;
                    return;
                }
            }
            if list.len() >= cap {
                list.remove(0);
            }
            list.push(gap);
        }

        fn record_drop(&mut self, node: &CoreNode, now_ms: u64) {
            let key = extract_business_key(node, self.run_id.as_deref());
            self.total_dropped = self.total_dropped.saturating_add(1);
            self.pending_dropped = self.pending_dropped.saturating_add(1);
            let gap = RecordingGapRecord {
                reason: RecordingGapReason::QueueFull,
                run_id: self.run_id.clone(),
                stream_name: key.as_ref().map(|k| k.stream_name.clone()),
                segment_index: None,
                segment_path: None,
                first_key: key.clone(),
                last_key: key,
                lost_count: 1,
                timestamp_ms: now_ms as i64,
                error_message: Some("outer_journal_queue_full".to_string()),
            };
            Self::push_coalesced(&mut self.all_gaps, MAX_IN_MEMORY_GAPS, gap.clone());
            Self::push_coalesced(&mut self.pending_gaps, MAX_PENDING_GAPS, gap);
        }

        fn record_external_gap(&mut self, lost_count: u64, reason: &str, now_ms: u64) -> RecordingGapRecord {
            let lost = lost_count.max(1);
            self.total_dropped = self.total_dropped.saturating_add(lost);
            self.pending_dropped = self.pending_dropped.saturating_add(lost);
            let msg = if reason.trim().is_empty() {
                "external_shutdown_drain_gap".to_string()
            } else {
                reason.trim().to_string()
            };
            let gap = RecordingGapRecord {
                reason: RecordingGapReason::UncleanClose,
                run_id: self.run_id.clone(),
                stream_name: None,
                segment_index: None,
                segment_path: None,
                first_key: None,
                last_key: None,
                lost_count: lost as i64,
                timestamp_ms: now_ms as i64,
                error_message: Some(msg),
            };
            Self::push_coalesced(&mut self.all_gaps, MAX_IN_MEMORY_GAPS, gap.clone());
            Self::push_coalesced(&mut self.pending_gaps, MAX_PENDING_GAPS, gap.clone());
            gap
        }

        fn take_pending(&mut self) -> (u64, Vec<RecordingGapRecord>) {
            let d = self.pending_dropped;
            self.pending_dropped = 0;
            let g = std::mem::take(&mut self.pending_gaps);
            (d, g)
        }

        fn restore_pending(&mut self, dropped: u64, gaps: Vec<RecordingGapRecord>) {
            if dropped == 0 && gaps.is_empty() {
                return;
            }
            self.pending_dropped = self.pending_dropped.saturating_add(dropped);
            let mut merged = gaps;
            merged.append(&mut self.pending_gaps);
            if merged.len() > MAX_PENDING_GAPS {
                let excess = merged.len() - MAX_PENDING_GAPS;
                merged.drain(0..excess);
            }
            self.pending_gaps = merged;
        }
    }

    pub(crate) struct JournalActor {
        base_path: PathBuf,
        tx: mpsc::SyncSender<JournalCmd>,
        worker: Mutex<Option<JoinHandle<()>>>,
        closed: AtomicBool,
        trackers: Mutex<JournalTrackers>,
        outer_drops: Mutex<OuterDropState>,
        final_metrics: Mutex<Option<DiskWriterMetrics>>,
    }

    impl JournalActor {
        pub(crate) fn open(cfg: JournalDiskWriterConfig) -> Result<Self, String> {
            Self::open_with_capacity_and_sink(
                cfg,
                DEFAULT_JOURNAL_CHANNEL_CAP,
                Box::new(FileSegmentSink::new()),
            )
        }

        pub(crate) fn open_with_capacity_and_sink(
            cfg: JournalDiskWriterConfig,
            capacity: usize,
            sink: Box<dyn JournalSegmentSink>,
        ) -> Result<Self, String> {
            let run_id = cfg
                .run_id
                .as_deref()
                .map(core::js_trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let mut writer = JournalDiskWriter::open_with_sink(cfg, sink)?;
            let base_path = writer.base_path().to_path_buf();
            let (tx, rx) = mpsc::sync_channel::<JournalCmd>(capacity.max(1));
            let handle = thread::Builder::new()
                .name("mev-ss-journal-io".into())
                .spawn(move || {
                    let mut pending = 0usize;
                    loop {
                        match rx.recv_timeout(Duration::from_millis(100)) {
                            Ok(JournalCmd::Enqueue(node, ts)) => {
                                let _ = writer.enqueue_record(&node, ts);
                                pending += 1;
                                while pending < 64 {
                                    match rx.try_recv() {
                                        Ok(JournalCmd::Enqueue(n2, t2)) => {
                                            let _ = writer.enqueue_record(&n2, t2);
                                            pending += 1;
                                        }
                                        Ok(JournalCmd::Flush(d, g, ack)) => {
                                            writer.record_external_queue_drops(d, g);
                                            writer.flush(ts);
                                            pending = 0;
                                            let _ = ack.try_send(());
                                        }
                                        Ok(JournalCmd::Metrics(d, g, rep)) => {
                                            writer.record_external_queue_drops(d, g);
                                            writer.flush(ts);
                                            pending = 0;
                                            let _ = rep.try_send(writer.metrics());
                                        }
                                        Ok(JournalCmd::Close(c, d, g, rep)) => {
                                            writer.record_external_queue_drops(d, g);
                                            let _ = rep.try_send(writer.close(c));
                                            return;
                                        }
                                        Err(_) => break,
                                    }
                                }
                                if pending >= 64 {
                                    writer.flush(ts);
                                    pending = 0;
                                }
                            }
                            Ok(JournalCmd::Flush(d, g, ack)) => {
                                writer.record_external_queue_drops(d, g);
                                writer.flush(system_now_unix_ms());
                                pending = 0;
                                let _ = ack.try_send(());
                            }
                            Ok(JournalCmd::Metrics(d, g, rep)) => {
                                writer.record_external_queue_drops(d, g);
                                writer.flush(system_now_unix_ms());
                                pending = 0;
                                let _ = rep.try_send(writer.metrics());
                            }
                            Ok(JournalCmd::Close(c, d, g, rep)) => {
                                writer.record_external_queue_drops(d, g);
                                let _ = rep.try_send(writer.close(c));
                                return;
                            }
                            Err(mpsc::RecvTimeoutError::Timeout) => {
                                if pending > 0 {
                                    writer.flush(system_now_unix_ms());
                                    pending = 0;
                                }
                            }
                            Err(mpsc::RecvTimeoutError::Disconnected) => {
                                let _ = writer.close(system_now_unix_ms());
                                return;
                            }
                        }
                    }
                })
                .map_err(|e| format!("spawn journal IO thread failed: {e}"))?;
            Ok(Self {
                base_path,
                tx,
                worker: Mutex::new(Some(handle)),
                closed: AtomicBool::new(false),
                trackers: Mutex::new(JournalTrackers::default()),
                outer_drops: Mutex::new(OuterDropState {
                    run_id,
                    ..OuterDropState::default()
                }),
                final_metrics: Mutex::new(None),
            })
        }

        pub(crate) fn send_record(&self, node: CoreNode, now_ms: u64) -> bool {
            if self.closed.load(Ordering::Acquire) {
                return false;
            }
            match self.tx.try_send(JournalCmd::Enqueue(node, now_ms as i64)) {
                Ok(()) => true,
                Err(mpsc::TrySendError::Full(JournalCmd::Enqueue(n, _)))
                | Err(mpsc::TrySendError::Disconnected(JournalCmd::Enqueue(n, _))) => {
                    lock_ok(&self.outer_drops).record_drop(&n, now_ms);
                    false
                }
                Err(_) => false,
            }
        }

        /// Records an explicit external gap (e.g. `shutdown_tsfn_drain_timeout`, `P0-15`) so
        /// `metrics()`, on-disk `recording_gap`, and `recorder_close { clean: false }` all
        /// surface the completeness gap deterministically.
        pub(crate) fn record_external_gap(&self, lost_count: u64, reason: &str, now_ms: u64) {
            if lost_count == 0 && reason.trim().is_empty() {
                return;
            }
            let gap = lock_ok(&self.outer_drops).record_external_gap(lost_count, reason, now_ms);
            if self.closed.load(Ordering::Acquire) {
                if let Some(ref mut fin) = *lock_ok(&self.final_metrics) {
                    let lost = lost_count.max(1);
                    fin.outer_dropped = fin.outer_dropped.saturating_add(lost);
                    fin.dropped = fin.dropped.saturating_add(lost);
                    fin.has_any_gap = true;
                    if fin.outer_gap_ranges.len() < MAX_IN_MEMORY_GAPS {
                        fin.outer_gap_ranges.push(gap);
                    }
                }
            }
        }

        pub(crate) fn send_frame(
            &self,
            s: &str,
            ep: u64,
            seq: u64,
            node: CoreNode,
            now_ms: u64,
        ) -> bool {
            if !self.send_record(node, now_ms) {
                return false;
            }
            lock_ok(&self.trackers)
                .written_frames
                .insert((s.into(), ep, seq));
            true
        }

        pub(crate) fn send_terminal_lifecycle_once(
            &self,
            s: &str,
            ep: u64,
            seq: u64,
            node: CoreNode,
            now_ms: u64,
        ) -> bool {
            let key = (s.to_string(), ep, seq);
            let mut g = lock_ok(&self.trackers);
            if g.terminal_lifecycles.contains(&key) {
                return false;
            }
            if !self.send_record(node, now_ms) {
                return false;
            }
            g.terminal_lifecycles.insert(key);
            true
        }

        pub(crate) fn send_disposition_lifecycle(
            &self,
            s: &str,
            ep: u64,
            seq: u64,
            node: CoreNode,
            now_ms: u64,
        ) -> bool {
            let mut g = lock_ok(&self.trackers);
            if !self.send_record(node, now_ms) {
                return false;
            }
            g.terminal_lifecycles.insert((s.into(), ep, seq));
            true
        }

        pub(crate) fn send_submitted_mark_once(
            &self,
            s: &str,
            ep: u64,
            seq: u64,
            sub_id: &str,
            node: CoreNode,
            now_ms: u64,
        ) -> bool {
            let key = (s.to_string(), ep, seq, sub_id.to_string());
            let mut g = lock_ok(&self.trackers);
            if g.submitted_marks.contains(&key) {
                return true;
            }
            if !self.send_record(node, now_ms) {
                return false;
            }
            g.submitted_marks.insert(key);
            true
        }

        pub(crate) fn unclosed_frame_keys(&self) -> Vec<(String, u64, u64)> {
            let g = lock_ok(&self.trackers);
            g.written_frames
                .iter()
                .filter(|k| !g.terminal_lifecycles.contains(*k))
                .cloned()
                .collect()
        }

        pub(crate) fn metrics(&self) -> Option<DiskWriterMetrics> {
            if self.closed.load(Ordering::Acquire) {
                return lock_ok(&self.final_metrics).clone();
            }
            let (d, g) = lock_ok(&self.outer_drops).take_pending();
            let (tx, rx) = mpsc::sync_channel(1);
            match self.tx.try_send(JournalCmd::Metrics(d, g, tx)) {
                Ok(()) => match rx.recv_timeout(Duration::from_secs(3)) {
                    Ok(mut m) => {
                        let od = lock_ok(&self.outer_drops);
                        if od.pending_dropped > 0 {
                            m.outer_dropped = m.outer_dropped.saturating_add(od.pending_dropped);
                            m.dropped = m.dropped.saturating_add(od.pending_dropped);
                            m.has_any_gap = true;
                            m.outer_gap_ranges.extend(od.pending_gaps.iter().cloned());
                        }
                        Some(m)
                    }
                    Err(_) => Some(self.fallback_outer_metrics()),
                },
                Err(mpsc::TrySendError::Full(JournalCmd::Metrics(d0, g0, _)))
                | Err(mpsc::TrySendError::Disconnected(JournalCmd::Metrics(d0, g0, _))) => {
                    lock_ok(&self.outer_drops).restore_pending(d0, g0);
                    Some(self.fallback_outer_metrics())
                }
                Err(_) => Some(self.fallback_outer_metrics()),
            }
        }

        fn fallback_outer_metrics(&self) -> DiskWriterMetrics {
            let od = lock_ok(&self.outer_drops);
            DiskWriterMetrics {
                file_path: self.base_path.clone(),
                current_segment_index: 0,
                segments_rotated: 0,
                queued: 0,
                queued_bytes: 0,
                ordinary_queued: 0,
                ordinary_queued_bytes: 0,
                submitted_queued: 0,
                submitted_queued_bytes: 0,
                dropped: od.total_dropped,
                submitted_dropped: 0,
                outer_dropped: od.total_dropped,
                outer_gap_ranges: od.all_gaps.clone(),
                recorded_frames: 0,
                recorded_unparented_frames: 0,
                recorded_submitted_frames: 0,
                recorded_submitted_marks: 0,
                recorded_lifecycle_events: 0,
                recorded_keepalives: 0,
                recorded_connectivity: 0,
                recorded_policies: 0,
                recorded_gap_markers: 0,
                bytes_written: 0,
                write_errors: 0,
                has_any_gap: od.total_dropped > 0,
                last_write_failed: false,
                wrote_close_marker: false,
                closed: self.closed.load(Ordering::Acquire),
            }
        }

        pub(crate) fn flush_sync(&self) {
            if self.closed.load(Ordering::Acquire) {
                return;
            }
            let (d, g) = lock_ok(&self.outer_drops).take_pending();
            let (tx, rx) = mpsc::sync_channel(1);
            match self.tx.send(JournalCmd::Flush(d, g, tx)) {
                Ok(()) => {
                    let _ = rx.recv_timeout(Duration::from_secs(3));
                }
                Err(mpsc::SendError(JournalCmd::Flush(d0, g0, _))) => {
                    lock_ok(&self.outer_drops).restore_pending(d0, g0);
                }
                Err(_) => {}
            }
        }

        pub(crate) fn close(&self, now_ms: u64) -> Option<DiskWriterMetrics> {
            if self.closed.swap(true, Ordering::AcqRel) {
                return lock_ok(&self.final_metrics).clone();
            }
            let (d, g) = lock_ok(&self.outer_drops).take_pending();
            let (tx, rx) = mpsc::sync_channel(1);
            let res = match self.tx.send(JournalCmd::Close(now_ms as i64, d, g, tx)) {
                Ok(()) => rx.recv_timeout(Duration::from_secs(5)).ok(),
                Err(mpsc::SendError(JournalCmd::Close(_, d0, g0, _))) => {
                    lock_ok(&self.outer_drops).restore_pending(d0, g0);
                    None
                }
                Err(_) => None,
            };
            if let Some(h) = lock_ok(&self.worker).take() {
                let _ = h.join();
            }
            *lock_ok(&self.final_metrics) = res.clone();
            res
        }
    }

    pub(crate) struct BoundedStdoutLogger {
        tx: RwLock<Option<mpsc::SyncSender<String>>>,
        worker: Mutex<Option<JoinHandle<()>>>,
        closed: AtomicBool,
        written: AtomicU64,
        dropped: AtomicU64,
    }

    impl BoundedStdoutLogger {
        pub(crate) fn spawn() -> Result<Self, String> {
            Self::spawn_inner(DEFAULT_STDOUT_LOG_CHANNEL_CAP, None)
        }

        #[cfg(test)]
        pub(crate) fn spawn_with_writer(
            capacity: usize,
            writer: Box<dyn Write + Send>,
        ) -> Result<Self, String> {
            Self::spawn_inner(capacity, Some(writer))
        }

        fn spawn_inner(
            capacity: usize,
            custom_writer: Option<Box<dyn Write + Send>>,
        ) -> Result<Self, String> {
            let (tx, rx) = mpsc::sync_channel::<String>(capacity.max(1));
            let handle = thread::Builder::new()
                .name("mev-ss-stdout-log".into())
                .spawn(move || {
                    let emit = |w: &mut dyn Write, s: &str| {
                        let _ = w.write_all(s.as_bytes());
                        if !s.ends_with('\n') {
                            let _ = w.write_all(b"\n");
                        }
                    };
                    let drain_loop = |w: &mut dyn Write| {
                        let mut n = 0usize;
                        loop {
                            match rx.recv_timeout(Duration::from_millis(100)) {
                                Ok(line) => {
                                    emit(w, &line);
                                    n += 1;
                                    if n >= 16 {
                                        let _ = w.flush();
                                        n = 0;
                                    }
                                }
                                Err(mpsc::RecvTimeoutError::Disconnected) => {
                                    while let Ok(line) = rx.try_recv() {
                                        emit(w, &line);
                                    }
                                    let _ = w.flush();
                                    return;
                                }
                                Err(mpsc::RecvTimeoutError::Timeout) => {
                                    if n > 0 {
                                        let _ = w.flush();
                                        n = 0;
                                    }
                                }
                            }
                        }
                    };
                    if let Some(mut custom) = custom_writer {
                        drain_loop(&mut *custom);
                    } else {
                        let stdout = io::stdout();
                        let mut w = BufWriter::with_capacity(64 * 1024, stdout.lock());
                        drain_loop(&mut w);
                    }
                })
                .map_err(|e| format!("spawn stdout logger failed: {e}"))?;
            Ok(Self {
                tx: RwLock::new(Some(tx)),
                worker: Mutex::new(Some(handle)),
                closed: AtomicBool::new(false),
                written: AtomicU64::new(0),
                dropped: AtomicU64::new(0),
            })
        }

        pub(crate) fn try_log_line(&self, line: String) {
            if self.closed.load(Ordering::Acquire) {
                self.dropped.fetch_add(1, Ordering::Relaxed);
                return;
            }
            let sent = read_ok(&self.tx)
                .as_ref()
                .is_some_and(|tx| tx.try_send(line).is_ok());
            if sent {
                self.written.fetch_add(1, Ordering::Relaxed);
            } else {
                self.dropped.fetch_add(1, Ordering::Relaxed);
            }
        }

        pub(crate) fn counts(&self) -> (u64, u64) {
            (
                self.written.load(Ordering::Relaxed),
                self.dropped.load(Ordering::Relaxed),
            )
        }

        /// `P0-16`: Reliably terminates the background logger by closing and dropping the last
        /// `SyncSender` BEFORE `join()` — zero deadlock even when the bounded queue is 100% full.
        pub(crate) fn close(&self) {
            self.closed.store(true, Ordering::Release);
            drop(write_ok(&self.tx).take());
            if let Some(h) = lock_ok(&self.worker).take() {
                let _ = h.join();
            }
        }
    }

    // ---- Shared Journal Metrics Wire & Pure CoreNode Builders / Replay Timeline ----------------

    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JournalMetricsOut {
        pub file_path: String,
        pub current_segment_index: u32,
        pub segments_rotated: u32,
        pub queued: usize,
        pub queued_bytes: usize,
        pub ordinary_queued: usize,
        pub ordinary_queued_bytes: usize,
        pub submitted_queued: usize,
        pub submitted_queued_bytes: usize,
        pub dropped: u64,
        pub submitted_dropped: u64,
        pub outer_dropped: u64,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        pub outer_gap_ranges: Vec<RecordingGapRecord>,
        pub recorded_frames: u64,
        pub recorded_unparented_frames: u64,
        pub recorded_submitted_frames: u64,
        pub recorded_submitted_marks: u64,
        pub recorded_lifecycle_events: u64,
        pub recorded_keepalives: u64,
        pub recorded_connectivity: u64,
        pub recorded_policies: u64,
        pub recorded_gap_markers: u64,
        pub bytes_written: u64,
        pub write_errors: u64,
        pub has_any_gap: bool,
        pub last_write_failed: bool,
        pub wrote_close_marker: bool,
        pub closed: bool,
    }

    impl From<DiskWriterMetrics> for JournalMetricsOut {
        fn from(m: DiskWriterMetrics) -> Self {
            Self {
                file_path: m.file_path.to_string_lossy().into_owned(),
                current_segment_index: m.current_segment_index,
                segments_rotated: m.segments_rotated,
                queued: m.queued,
                queued_bytes: m.queued_bytes,
                ordinary_queued: m.ordinary_queued,
                ordinary_queued_bytes: m.ordinary_queued_bytes,
                submitted_queued: m.submitted_queued,
                submitted_queued_bytes: m.submitted_queued_bytes,
                dropped: m.dropped,
                submitted_dropped: m.submitted_dropped,
                outer_dropped: m.outer_dropped,
                outer_gap_ranges: m.outer_gap_ranges,
                recorded_frames: m.recorded_frames,
                recorded_unparented_frames: m.recorded_unparented_frames,
                recorded_submitted_frames: m.recorded_submitted_frames,
                recorded_submitted_marks: m.recorded_submitted_marks,
                recorded_lifecycle_events: m.recorded_lifecycle_events,
                recorded_keepalives: m.recorded_keepalives,
                recorded_connectivity: m.recorded_connectivity,
                recorded_policies: m.recorded_policies,
                recorded_gap_markers: m.recorded_gap_markers,
                bytes_written: m.bytes_written,
                write_errors: m.write_errors,
                has_any_gap: m.has_any_gap,
                last_write_failed: m.last_write_failed,
                wrote_close_marker: m.wrote_close_marker,
                closed: m.closed,
            }
        }
    }

    /// Fluent builder for strongly-typed `CoreNode::Object` journal records.
    pub(crate) struct CoreObj(Vec<(String, CoreNode)>);
    impl CoreObj {
        pub(crate) fn new(kind: &str) -> Self {
            Self(vec![
                ("type".into(), CoreNode::Str(kind.into())),
                ("schema".into(), CoreNode::Str(LIVE_STATE_STREAM_FRAMES_SCHEMA.into())),
            ])
        }
        pub(crate) fn empty() -> Self { Self(Vec::new()) }
        pub(crate) fn s(mut self, k: &str, v: impl Into<String>) -> Self { self.0.push((k.into(), CoreNode::Str(v.into()))); self }
        pub(crate) fn u(mut self, k: &str, v: u64) -> Self { self.0.push((k.into(), CoreNode::UInt(v))); self }
        pub(crate) fn b(mut self, k: &str, v: bool) -> Self { self.0.push((k.into(), CoreNode::Bool(v))); self }
        pub(crate) fn n(mut self, k: &str, v: CoreNode) -> Self { self.0.push((k.into(), v)); self }
        pub(crate) fn os(mut self, k: &str, v: Option<&str>) -> Self { if let Some(x) = v { self.0.push((k.into(), CoreNode::Str(x.into()))); } self }
        pub(crate) fn ou(mut self, k: &str, v: Option<u64>) -> Self { if let Some(x) = v { self.0.push((k.into(), CoreNode::UInt(x))); } self }
        pub(crate) fn of(mut self, k: &str, v: Option<f64>) -> Self { if let Some(x) = v { self.0.push((k.into(), CoreNode::Float(x))); } self }
        pub(crate) fn build(self) -> CoreNode { CoreNode::Object(self.0) }
    }

    fn str_arr(items: &[String]) -> CoreNode {
        CoreNode::Array(items.iter().map(|s| CoreNode::Str(s.clone())).collect())
    }

    pub(crate) fn snapshot_to_core_node(snap: &StreamFrameSnapshot, scrubbed_url: &str) -> CoreNode {
        let venues: Vec<CoreNode> = snap
            .venues
            .iter()
            .map(|v| {
                CoreObj::empty()
                    .s("venueKey", &v.venue_key)
                    .os("quoteAddress", v.quote_address.as_deref())
                    .os("maker", v.maker.as_deref())
                    .n("pricedAddresses", str_arr(&v.priced_addresses))
                    .n("stateDiffAddresses", str_arr(&v.state_diff_addresses))
                    .n("stateDiff", core::state_diff_to_core_node(&v.state_diff))
                    .s("inputDigest", &v.input_digest)
                    .u("updatedAtMs", v.updated_at_ms.max(0.0) as u64)
                    .u("expiresAtMs", v.expires_at_ms.max(0.0) as u64)
                    .build()
            })
            .collect();
        let mut obj = CoreObj::empty()
            .s("streamName", &snap.stream_name)
            .s("wsUrl", scrubbed_url)
            .u("connectionEpoch", snap.connection_epoch)
            .u("seq", snap.seq)
            .ou("targetBlock", snap.target_block)
            .ou("targetSlot", snap.target_slot)
            .os("feeRecipient", snap.fee_recipient.as_deref())
            .b("hasTrustedMetadata", snap.has_trusted_metadata)
            .u("receivedAtMs", snap.received_at_ms.max(0.0) as u64)
            .u("earliestExpiresAtMs", snap.earliest_expires_at_ms.max(0.0) as u64)
            .u("activeVenueCount", snap.active_venue_count as u64)
            .n("venues", CoreNode::Array(venues))
            .n("pricedAddresses", str_arr(&snap.priced_addresses))
            .n("stateDiffAddresses", str_arr(&snap.state_diff_addresses))
            .n("withdrawnAddresses", str_arr(&snap.withdrawn_addresses))
            .n("conflictingAddresses", str_arr(&snap.conflicting_addresses))
            .n("mergedStateDiff", core::state_diff_to_core_node(&snap.merged_state_diff))
            .s("stateDiffDigest", &snap.state_diff_digest)
            .u("slotCount", snap.slot_count as u64);
        if let Some(ref digs) = snap.venue_input_digests {
            obj = obj.n(
                "venueInputDigests",
                CoreNode::Object(
                    digs.iter()
                        .map(|(k, v)| (k.clone(), CoreNode::Str(v.clone())))
                        .collect(),
                ),
            );
        }
        obj.build()
    }

    pub(crate) enum ReplayEventKind {
        Connectivity {
            stream_name: String,
            connected: bool,
            reason: Option<String>,
        },
        Keepalive {
            stream_name: String,
            event: StreamKeepaliveEvent,
        },
        Frame {
            stream_name: String,
            raw_wire_json: String,
        },
        SubmittedMark {
            stream_name: String,
            connection_epoch: u64,
            seq: u64,
            target_block: u64,
            parent_block: u64,
            parent_block_hash: String,
            submission_id: Option<String>,
            wave: Option<u32>,
        },
    }

    pub(crate) struct ReplayTimelineEvent {
        pub(crate) ts_ms: u64,
        pub(crate) order: u64,
        pub(crate) kind: ReplayEventKind,
    }

    fn normalize_stream_key_local(name: &str) -> String {
        let t = name.trim();
        if t.is_empty() {
            "bombora".into()
        } else {
            t.to_ascii_lowercase()
        }
    }

    pub(crate) fn recorded_frame_node_to_wire_json(frame: &CoreNode, ts_ms: u64) -> Option<String> {
        let wrap_diff = |entries: &[(String, CoreNode)]| {
            CoreNode::Object(
                entries
                    .iter()
                    .map(|(a, sl)| (a.clone(), CoreNode::Object(vec![("stateDiff".into(), sl.clone())])))
                    .collect(),
            )
        };
        let (tb, tslot, mut wire_venues) = (frame.get("targetBlock"), frame.get("targetSlot"), Vec::new());
        if let Some(vs) = frame.get("venues").and_then(CoreNode::as_array) {
            for v in vs {
                let mut e = vec![("timestamp".into(), CoreNode::UInt(ts_ms))];
                if let Some(b) = tb { e.push(("blockNumber".into(), b.clone())); }
                if let Some(sl) = tslot { e.push(("slot".into(), sl.clone())); }
                for k in ["quoteAddress", "maker", "pricedAddresses"] {
                    if let Some(val) = v.get(k) { e.push((k.into(), val.clone())); }
                }
                if let Some(sd) = v.get("stateDiff").and_then(CoreNode::as_object) {
                    e.push(("stateOverride".into(), wrap_diff(sd)));
                }
                wire_venues.push(CoreNode::Object(e));
            }
        } else if let Some(msd) = frame.get("mergedStateDiff").and_then(CoreNode::as_object) {
            let mut e = vec![
                ("timestamp".into(), CoreNode::UInt(ts_ms)),
                ("venue".into(), CoreNode::Str("recorded".into())),
                ("stateOverride".into(), wrap_diff(msd)),
            ];
            if let Some(b) = tb { e.push(("blockNumber".into(), b.clone())); }
            if let Some(pa) = frame.get("pricedAddresses") { e.push(("pricedAddresses".into(), pa.clone())); }
            wire_venues.push(CoreNode::Object(e));
        }
        serde_json::to_string(&CoreNode::Object(vec![("venues".into(), CoreNode::Array(wire_venues))])).ok()
    }

    pub(crate) fn build_replay_timeline(
        parsed: &ParsedJournalOutput,
        stream_filter: Option<&str>,
        start_seq: Option<u64>,
        end_seq: Option<u64>,
    ) -> Vec<ReplayTimelineEvent> {
        let filter_s = stream_filter.map(normalize_stream_key_local);
        let (mut events, mut ord) = (Vec::new(), 0u64);
        for ev in &parsed.connectivity_events {
            let sn = normalize_stream_key_local(&ev.stream_name);
            if filter_s.as_ref().is_some_and(|f| f != &sn) { continue; }
            ord += 1;
            events.push(ReplayTimelineEvent {
                ts_ms: ev.received_at_ms.max(0) as u64,
                order: ord,
                kind: ReplayEventKind::Connectivity {
                    stream_name: sn,
                    connected: ev.connected,
                    reason: ev.reason.clone(),
                },
            });
        }
        for ka in &parsed.keepalive_events {
            let sn = normalize_stream_key_local(&ka.stream_name);
            if filter_s.as_ref().is_some_and(|f| f != &sn) { continue; }
            ord += 1;
            let event = StreamKeepaliveEvent {
                stream_name: sn.clone(),
                connection_epoch: ka.connection_epoch.max(1) as u64,
                target_block: ka.target_block.flatten().map(|b| b.max(0) as u64),
                target_slot: None,
                received_at_ms: ka.received_at_ms as f64,
                earliest_expires_at_ms: ka.earliest_expires_at_ms as f64,
                venue_expires_at_ms: ka
                    .venue_expires_at_ms
                    .as_ref()
                    .map(|m| m.iter().map(|(k, &v)| (k.clone(), v as f64)).collect())
                    .unwrap_or_default(),
                state_diff_digest: ka.state_diff_digest.clone(),
                venue_input_digests: ka
                    .venue_input_digests
                    .as_ref()
                    .map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
                    .unwrap_or_default(),
            };
            events.push(ReplayTimelineEvent {
                ts_ms: ka.received_at_ms.max(0) as u64,
                order: ord,
                kind: ReplayEventKind::Keepalive { stream_name: sn, event },
            });
        }
        for bundle in &parsed.bundles {
            let sn = normalize_stream_key_local(&bundle.stream_name);
            if filter_s.as_ref().is_some_and(|f| f != &sn) { continue; }
            for f in &bundle.frames {
                let fseq = f.get("seq").and_then(CoreNode::as_safe_i64).unwrap_or(0).max(0) as u64;
                if start_seq.is_some_and(|s| fseq < s) || end_seq.is_some_and(|e| fseq > e) { continue; }
                let ts_ms = f.get("receivedAtMs").and_then(CoreNode::as_f64).map(|v| v.max(0.0) as u64).unwrap_or(0);
                if let Some(raw_wire_json) = recorded_frame_node_to_wire_json(f, ts_ms) {
                    ord += 1;
                    events.push(ReplayTimelineEvent {
                        ts_ms,
                        order: ord,
                        kind: ReplayEventKind::Frame { stream_name: sn.clone(), raw_wire_json },
                    });
                }
                if f.get("submitted").and_then(CoreNode::as_bool) == Some(true) {
                    ord += 1;
                    events.push(ReplayTimelineEvent {
                        ts_ms: ts_ms.saturating_add(1),
                        order: ord,
                        kind: ReplayEventKind::SubmittedMark {
                            stream_name: sn.clone(),
                            connection_epoch: f.get("connectionEpoch").and_then(CoreNode::as_safe_i64).unwrap_or(1).max(1) as u64,
                            seq: fseq,
                            target_block: f.get("targetBlock").and_then(CoreNode::as_safe_i64).unwrap_or(bundle.parent_block + 1).max(0) as u64,
                            parent_block: bundle.parent_block.max(0) as u64,
                            parent_block_hash: bundle.parent_block_hash.clone(),
                            submission_id: f.get("submissionId").and_then(CoreNode::as_str).map(str::to_string),
                            wave: f.get("wave").and_then(CoreNode::as_safe_i64).map(|w| w.max(0) as u32),
                        },
                    });
                }
            }
        }
        events.sort_by(|a, b| a.ts_ms.cmp(&b.ts_ms).then_with(|| a.order.cmp(&b.order)));
        events
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::io::BufRead;
        use std::sync::atomic::{AtomicU64, Ordering};

        static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(1);

        struct TempDirGuard {
            path: PathBuf,
        }

        impl TempDirGuard {
            fn new(prefix: &str) -> Self {
                let seq = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
                let path = std::env::temp_dir()
                    .join(format!("ssj-test-{prefix}-{}-{seq}", std::process::id()));
                let _ = fs::remove_dir_all(&path);
                fs::create_dir_all(&path).ok();
                Self { path }
            }
        }

        impl Drop for TempDirGuard {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.path);
            }
        }

        fn make_frame_node(seq: i64, submitted: bool, payload_pad: usize) -> CoreNode {
            let h = format!("0x{}", "a1".repeat(32));
            let pad_val = format!("0x{:064x}", seq.unsigned_abs());
            let mut slot_entries = vec![(
                "0x0000000000000000000000000000000000000000000000000000000000000001".to_string(),
                CoreNode::Str(pad_val.clone()),
            )];
            for i in 0..payload_pad {
                slot_entries.push((format!("0x{:064x}", i + 2), CoreNode::Str(pad_val.clone())));
            }
            let frame_inner = CoreNode::Object(vec![
                ("streamName".into(), CoreNode::Str("bombora".into())),
                ("connectionEpoch".into(), CoreNode::Int(1)),
                ("seq".into(), CoreNode::Int(seq)),
                ("targetBlock".into(), CoreNode::Int(200)),
                (
                    "receivedAtMs".into(),
                    CoreNode::Int(1_700_000_000_000 + seq),
                ),
                (
                    "earliestExpiresAtMs".into(),
                    CoreNode::Int(1_700_000_001_500 + seq),
                ),
                (
                    "wsUrl".into(),
                    CoreNode::Str("wss://secret.example.com?token=secret123".into()),
                ),
                (
                    "mergedStateDiff".into(),
                    CoreNode::Object(vec![(
                        "0x1111111111111111111111111111111111111111".into(),
                        CoreNode::Object(slot_entries),
                    )]),
                ),
            ]);
            let mut outer = vec![
                ("type".into(), CoreNode::Str("frame".into())),
                (
                    "schema".into(),
                    CoreNode::Str(LIVE_STATE_STREAM_FRAMES_SCHEMA.into()),
                ),
                ("runId".into(), CoreNode::Str("disk-test".into())),
                ("parentBlock".into(), CoreNode::Int(199)),
                ("parentBlockHash".into(), CoreNode::Str(h)),
                ("streamName".into(), CoreNode::Str("bombora".into())),
                ("connectionEpoch".into(), CoreNode::Int(1)),
                ("seq".into(), CoreNode::Int(seq)),
                ("frame".into(), frame_inner),
            ];
            if submitted {
                outer.push(("submitted".into(), CoreNode::Bool(true)));
                outer.push(("submissionId".into(), CoreNode::Str(format!("sub-{seq}"))));
            }
            CoreNode::Object(outer)
        }

        fn make_lifecycle_node(seq: i64, outcome: &str) -> CoreNode {
            let h = format!("0x{}", "a1".repeat(32));
            CoreNode::Object(vec![
                ("type".into(), CoreNode::Str("frame_lifecycle".into())),
                (
                    "schema".into(),
                    CoreNode::Str(LIVE_STATE_STREAM_FRAMES_SCHEMA.into()),
                ),
                ("runId".into(), CoreNode::Str("disk-test".into())),
                ("streamName".into(), CoreNode::Str("bombora".into())),
                ("connectionEpoch".into(), CoreNode::Int(1)),
                ("seq".into(), CoreNode::Int(seq)),
                ("targetBlock".into(), CoreNode::Int(200)),
                ("parentBlock".into(), CoreNode::Int(199)),
                ("parentBlockHash".into(), CoreNode::Str(h)),
                ("lifecycleOutcome".into(), CoreNode::Str(outcome.into())),
                (
                    "recordedAtMs".into(),
                    CoreNode::Int(1_700_000_000_500 + seq),
                ),
            ])
        }

        struct FaultInjectSink {
            inner: FileSegmentSink,
            write_calls: usize,
            fail_on_calls: Vec<usize>,
        }

        impl FaultInjectSink {
            fn new(fail_on_calls: Vec<usize>) -> Self {
                Self {
                    inner: FileSegmentSink::new(),
                    write_calls: 0,
                    fail_on_calls,
                }
            }
        }

        impl JournalSegmentSink for FaultInjectSink {
            fn open_segment(&mut self, path: &Path) -> io::Result<()> {
                self.inner.open_segment(path)
            }
            fn write_record(&mut self, bytes: &[u8]) -> io::Result<()> {
                self.write_calls += 1;
                if self.fail_on_calls.contains(&self.write_calls) {
                    return Err(io::Error::new(
                        io::ErrorKind::StorageFull,
                        format!("ENOSPC: injected fault on write {}", self.write_calls),
                    ));
                }
                self.inner.write_record(bytes)
            }
            fn flush_segment(&mut self) -> io::Result<()> {
                self.inner.flush_segment()
            }
        }

        #[test]
        fn real_tempdir_0600_mode_rotation_and_full_8_type_roundtrip_readback() {
            let td = TempDirGuard::new("rot");
            let run_dir = td.path.join("run-1");
            fs::create_dir_all(&run_dir).ok();
            let base = run_dir.join("state-stream-frames.jsonl");
            let mut cfg = JournalDiskWriterConfig::new(base.clone(), run_dir.clone());
            cfg.run_id = Some("disk-test".into());
            cfg.max_segment_bytes = 2_048;

            let mut writer = JournalDiskWriter::open(cfg).ok();
            assert!(writer.is_some());
            if let Some(ref mut w) = writer {
                let policy = CoreNode::Object(vec![
                    ("type".into(), CoreNode::Str("policy".into())),
                    ("streamName".into(), CoreNode::Str("bombora".into())),
                    (
                        "policy".into(),
                        CoreNode::Object(vec![("evalTimeoutMs".into(), CoreNode::Int(280))]),
                    ),
                ]);
                let conn = CoreNode::Object(vec![
                    ("type".into(), CoreNode::Str("stream_connectivity".into())),
                    ("streamName".into(), CoreNode::Str("bombora".into())),
                    ("connectionEpoch".into(), CoreNode::Int(1)),
                    ("connected".into(), CoreNode::Bool(true)),
                    ("reason".into(), CoreNode::Str("ws_open".into())),
                    ("receivedAtMs".into(), CoreNode::Int(1_700_000_000_000)),
                ]);
                let ka = CoreNode::Object(vec![
                    ("type".into(), CoreNode::Str("frame_keepalive".into())),
                    ("streamName".into(), CoreNode::Str("bombora".into())),
                    ("connectionEpoch".into(), CoreNode::Int(1)),
                    ("seq".into(), CoreNode::Int(1)),
                    ("receivedAtMs".into(), CoreNode::Int(1_700_000_000_050)),
                    (
                        "earliestExpiresAtMs".into(),
                        CoreNode::Int(1_700_000_001_550),
                    ),
                ]);
                assert_eq!(w.enqueue_record(&policy, 1_700_000_000_000), Ok(true));
                assert_eq!(w.enqueue_record(&conn, 1_700_000_000_000), Ok(true));
                assert_eq!(w.enqueue_record(&ka, 1_700_000_000_050), Ok(true));
                for seq in 1..=6 {
                    assert_eq!(
                        w.enqueue_record(&make_frame_node(seq, seq == 3, 6), 1_700_000_000_100),
                        Ok(true)
                    );
                    assert_eq!(
                        w.enqueue_record(
                            &make_lifecycle_node(
                                seq,
                                if seq == 3 { "submitted" } else { "unsubmitted" }
                            ),
                            1_700_000_000_200
                        ),
                        Ok(true)
                    );
                }
                let metrics = w.close(1_700_000_005_000);
                assert!(metrics.closed);
                assert!(metrics.wrote_close_marker);
                assert!(!metrics.last_write_failed);
                assert!(metrics.segments_rotated >= 2);
                assert_eq!(metrics.recorded_frames, 6);
                assert_eq!(metrics.recorded_submitted_frames, 1);
                assert_eq!(metrics.recorded_lifecycle_events, 6);
                assert_eq!(metrics.recorded_keepalives, 1);
                assert_eq!(metrics.recorded_connectivity, 1);
                assert_eq!(metrics.recorded_policies, 1);
            }

            // Verify 0600 permissions AND credential scrubbing on every segment file on disk.
            let segs = discover_journal_segments(&base).ok();
            assert!(segs.is_some());
            if let Some(segs) = segs {
                assert!(segs.len() >= 3);
                assert_eq!(segs[0].0, 0);
                assert_eq!(segs[1].0, 1);
                assert!(segs[1]
                    .1
                    .to_string_lossy()
                    .ends_with("state-stream-frames.0001.jsonl"));
                for (_, p) in &segs {
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        let mode = fs::metadata(p).map(|m| m.permissions().mode() & 0o777);
                        assert_eq!(mode.ok(), Some(0o600));
                    }
                    let mut text = String::new();
                    if let Ok(f) = fs::File::open(p) {
                        let mut reader = BufReader::new(f);
                        let mut line = String::new();
                        while let Ok(n) = reader.read_line(&mut line) {
                            if n == 0 {
                                break;
                            }
                            text.push_str(&line);
                            line.clear();
                        }
                    }
                    assert!(
                        !text.contains("secret123"),
                        "wsUrl must be scrubbed from disk"
                    );
                    assert!(!text.contains("wsUrl"), "wsUrl key must never be persisted");
                }
            }

            // Cold disk readback through `core::JournalStreamParser` (WaveCStrict): 100% complete!
            let parsed =
                read_journal_segments(&base, StreamParserOptions::default(), 1_700_000_006_000)
                    .ok();
            assert!(parsed.is_some());
            if let Some(p) = parsed {
                assert_eq!(p.completeness_status, "complete");
                assert!(!p.has_incomplete_data);
                assert_eq!(p.stats.parsed_frames, 6);
                assert_eq!(p.stats.lifecycle_lines, 6);
                assert_eq!(p.stats.keepalive_lines, 1);
                assert_eq!(p.stats.connectivity_lines, 1);
                assert_eq!(p.stats.malformed_lines, 0);
                assert_eq!(p.stats.duplicate_frames_skipped, 0);
                assert!(p.close_marker.as_ref().is_some_and(|c| c.clean));
            }
        }

        #[test]
        fn injected_final_enospc_omits_recorder_close_and_marks_incomplete_unknown() {
            let td = TempDirGuard::new("enospc-final");
            let run_dir = td.path.join("run-enospc");
            fs::create_dir_all(&run_dir).ok();
            let base = run_dir.join("state-stream-frames.jsonl");
            let cfg = JournalDiskWriterConfig::new(base.clone(), run_dir);
            // Fail writes 2, 3, 4 permanently (final write hits ENOSPC -> MUST omit recorder_close!).
            let sink = Box::new(FaultInjectSink::new(vec![2, 3, 4]));
            let mut w = match JournalDiskWriter::open_with_sink(cfg, sink) {
                Ok(w) => w,
                Err(e) => {
                    assert!(e.is_empty(), "unexpected open error: {e}");
                    return;
                }
            };
            assert_eq!(
                w.enqueue_record(&make_frame_node(1, false, 1), 1000),
                Ok(true)
            );
            w.flush(1001);
            assert_eq!(
                w.enqueue_record(&make_frame_node(2, false, 1), 1002),
                Ok(true)
            );
            let m = w.close(1005);
            assert!(m.last_write_failed);
            assert!(!m.wrote_close_marker);
            assert_eq!(m.write_errors, 1);

            let parsed = read_journal_segments(&base, StreamParserOptions::default(), 2000).ok();
            assert!(parsed.is_some());
            if let Some(p) = parsed {
                assert_eq!(p.completeness_status, "incomplete_unknown");
                assert!(p.close_marker.is_none());
                assert!(p
                    .recording_gaps
                    .iter()
                    .any(|g| g.reason == RecordingGapReason::MissingCloseMarker));
            }
        }

        #[test]
        fn g7_transient_enospc_then_recovery_writes_unclean_recorder_close() {
            let td = TempDirGuard::new("enospc-recover");
            let run_dir = td.path.join("run-rec");
            fs::create_dir_all(&run_dir).ok();
            let base = run_dir.join("state-stream-frames.jsonl");
            let cfg = JournalDiskWriterConfig::new(base.clone(), run_dir);
            // Fail ONLY write #2; write #3 recovers -> G7 MUST write `recorder_close` with `clean: false`!
            let sink = Box::new(FaultInjectSink::new(vec![2]));
            let mut w = match JournalDiskWriter::open_with_sink(cfg, sink) {
                Ok(w) => w,
                Err(e) => {
                    assert!(e.is_empty(), "unexpected open error: {e}");
                    return;
                }
            };
            assert_eq!(
                w.enqueue_record(&make_frame_node(1, false, 1), 1000),
                Ok(true)
            );
            w.flush(1001);
            assert_eq!(
                w.enqueue_record(&make_frame_node(2, false, 1), 1002),
                Ok(true)
            );
            w.flush(1003); // fails on write #2 -> records write_error gap
            assert_eq!(
                w.enqueue_record(&make_frame_node(3, false, 1), 1004),
                Ok(true)
            );
            let m = w.close(1005); // write #3 succeeds, gap flushes, G7 writes recorder_close(clean=false)
            assert!(!m.last_write_failed);
            assert!(m.wrote_close_marker);
            assert_eq!(m.write_errors, 1);
            assert!(m.recorded_gap_markers >= 1);

            let parsed = read_journal_segments(&base, StreamParserOptions::default(), 2000).ok();
            assert!(parsed.is_some());
            if let Some(p) = parsed {
                assert_eq!(p.completeness_status, "incomplete_unknown");
                assert!(p.close_marker.as_ref().is_some_and(|c| !c.clean));
                assert!(p
                    .recording_gaps
                    .iter()
                    .any(|g| g.reason == RecordingGapReason::WriteError));
                assert!(p
                    .recording_gaps
                    .iter()
                    .any(|g| g.reason == RecordingGapReason::UncleanClose));
            }
        }

        #[test]
        fn p0_d5_authorized_run_dir_rejects_parent_and_symlink_escapes() {
            let td = TempDirGuard::new("auth-lock");
            let auth = td.path.join("authorized");
            let outside = td.path.join("outside");
            fs::create_dir_all(&auth).ok();
            fs::create_dir_all(&outside).ok();

            // 1. Direct outside path rejected
            let direct_out = outside.join("state-stream-frames.jsonl");
            assert!(JournalDiskWriter::open(JournalDiskWriterConfig::new(
                direct_out,
                auth.clone()
            ))
            .is_err());

            // 2. Lexical `..` escape rejected
            let dotdot = auth
                .join("..")
                .join("outside")
                .join("state-stream-frames.jsonl");
            assert!(
                JournalDiskWriter::open(JournalDiskWriterConfig::new(dotdot, auth.clone()))
                    .is_err()
            );

            // 3. Symlink subdir inside authorized pointing outside rejected
            #[cfg(unix)]
            {
                let link_dir = auth.join("escape-link");
                assert!(std::os::unix::fs::symlink(&outside, &link_dir).is_ok());
                let via_link = link_dir.join("state-stream-frames.jsonl");
                assert!(JournalDiskWriter::open(JournalDiskWriterConfig::new(
                    via_link,
                    auth.clone()
                ))
                .is_err());

                // 4. Leaf symlink inside authorized pointing outside rejected
                let leaf_target = outside.join("target.jsonl");
                let _ = File::create(&leaf_target);
                let leaf_link = auth.join("leaf-link.jsonl");
                assert!(std::os::unix::fs::symlink(&leaf_target, &leaf_link).is_ok());
                assert!(JournalDiskWriter::open(JournalDiskWriterConfig::new(
                    leaf_link,
                    auth.clone()
                ))
                .is_err());
            }

            // 5. Legitimate path inside authorized accepted
            let valid = auth.join("sub").join("state-stream-frames.jsonl");
            assert!(JournalDiskWriter::open(JournalDiskWriterConfig::new(valid, auth)).is_ok());
        }

        #[test]
        fn p0_d3_dual_pool_submitted_frames_preserved_under_ordinary_queue_saturation() {
            let td = TempDirGuard::new("dual-pool");
            let run_dir = td.path.join("run-dp");
            fs::create_dir_all(&run_dir).ok();
            let base = run_dir.join("state-stream-frames.jsonl");
            let mut cfg = JournalDiskWriterConfig::new(base.clone(), run_dir);
            cfg.retention = DualPoolRetentionConfig {
                ordinary_max_items: 2,
                ordinary_max_bytes: 4_096,
                submitted_max_items: 8,
                submitted_max_bytes: 32_768,
            };
            let mut w = match JournalDiskWriter::open(cfg) {
                Ok(w) => w,
                Err(e) => {
                    assert!(e.is_empty(), "unexpected open error: {e}");
                    return;
                }
            };
            // Saturate ordinary pool completely without flushing!
            assert_eq!(
                w.enqueue_record(&make_frame_node(1, false, 1), 1000),
                Ok(true)
            );
            assert_eq!(
                w.enqueue_record(&make_frame_node(2, false, 1), 1001),
                Ok(true)
            );
            assert_eq!(
                w.enqueue_record(&make_frame_node(3, false, 1), 1002),
                Ok(false)
            );
            assert_eq!(
                w.enqueue_record(&make_frame_node(4, false, 1), 1003),
                Ok(false)
            );
            let mid = w.metrics();
            assert_eq!(mid.ordinary_queued, 2);
            assert_eq!(mid.dropped, 2);

            // Submitted frames STILL admitted into dedicated submitted pool (0 submitted drops)!
            assert_eq!(
                w.enqueue_record(&make_frame_node(10, true, 1), 1004),
                Ok(true)
            );
            assert_eq!(
                w.enqueue_record(&make_frame_node(11, true, 1), 1005),
                Ok(true)
            );
            let mid2 = w.metrics();
            assert_eq!(mid2.submitted_queued, 2);
            assert_eq!(mid2.submitted_dropped, 0);

            let fin = w.close(1010);
            assert_eq!(fin.recorded_submitted_frames, 2);
            assert_eq!(fin.submitted_dropped, 0);
            assert_eq!(fin.dropped, 2);
            assert!(fin.wrote_close_marker);

            // Cold readback verifies both submitted frames (seq 10, 11) survived!
            let parsed = read_journal_segments(&base, StreamParserOptions::default(), 2000).ok();
            assert!(parsed.is_some());
            if let Some(p) = parsed {
                assert_eq!(p.bundles.len(), 1);
                let seqs: Vec<i64> = p.bundles[0]
                    .frames
                    .iter()
                    .filter_map(|f| f.get("seq").and_then(CoreNode::as_safe_i64))
                    .collect();
                assert!(seqs.contains(&10));
                assert!(seqs.contains(&11));
                // Clean=false close marker because ordinary drops occurred!
                assert!(p.close_marker.as_ref().is_some_and(|c| !c.clean));
            }
        }

        #[test]
        fn missing_middle_segment_detected_and_illegal_dynamic_rfq_rejected() {
            let td = TempDirGuard::new("missing-seg");
            let run_dir = td.path.join("run-ms");
            fs::create_dir_all(&run_dir).ok();
            let base = run_dir.join("state-stream-frames.jsonl");
            let mut cfg = JournalDiskWriterConfig::new(base.clone(), run_dir);
            cfg.max_segment_bytes = 1_200;
            let mut w = match JournalDiskWriter::open(cfg) {
                Ok(w) => w,
                Err(e) => {
                    assert!(e.is_empty(), "unexpected open error: {e}");
                    return;
                }
            };
            // P0-D2: illegal `dynamic_rfq_executions` record type MUST be refused!
            let illegal = CoreNode::Object(vec![
                (
                    "type".into(),
                    CoreNode::Str("dynamic_rfq_executions".into()),
                ),
                ("streamName".into(), CoreNode::Str("bombora".into())),
            ]);
            assert!(w.enqueue_record(&illegal, 1000).is_err());

            for seq in 1..=6 {
                assert_eq!(
                    w.enqueue_record(&make_frame_node(seq, false, 6), 1000 + seq),
                    Ok(true)
                );
            }
            let m = w.close(2000);
            assert!(m.segments_rotated >= 2);

            // Delete middle segment `.0001.jsonl`
            let seg1 = state_stream_segment_path(&base, 1);
            assert!(seg1.exists());
            let _ = fs::remove_file(&seg1);

            let parsed = read_journal_segments(&base, StreamParserOptions::default(), 3000).ok();
            assert!(parsed.is_some());
            if let Some(p) = parsed {
                assert_eq!(p.completeness_status, "incomplete_unknown");
                assert!(p
                    .recording_gaps
                    .iter()
                    .any(|g| g.reason == RecordingGapReason::MissingSegment));
            }
        }

        #[test]
        fn sigkill_truncated_tail_distinguished_from_clean_and_unclean_close() {
            let td = TempDirGuard::new("sigkill-tail");
            let run_dir = td.path.join("run-sk");
            fs::create_dir_all(&run_dir).ok();
            let base = run_dir.join("state-stream-frames.jsonl");
            let mut w = match JournalDiskWriter::open(JournalDiskWriterConfig::new(
                base.clone(),
                run_dir,
            )) {
                Ok(w) => w,
                Err(e) => {
                    assert!(e.is_empty(), "unexpected open error: {e}");
                    return;
                }
            };
            assert_eq!(
                w.enqueue_record(&make_frame_node(1, false, 1), 1000),
                Ok(true)
            );
            w.flush(1001);
            // Simulate SIGKILL: drop writer WITHOUT calling close(), and append partial torn line!
            drop(w);
            if let Ok(mut f) = OpenOptions::new().append(true).open(&base) {
                let _ = f.write_all(b"{\"type\":\"frame\",\"seq\":2,\"partial_crash");
            }
            let parsed = read_journal_segments(&base, StreamParserOptions::default(), 2000).ok();
            assert!(parsed.is_some());
            if let Some(p) = parsed {
                assert_eq!(p.completeness_status, "incomplete_unknown");
                assert!(p.close_marker.is_none());
                assert!(p
                    .recording_gaps
                    .iter()
                    .any(|g| g.reason == RecordingGapReason::TruncatedTail));
                assert!(p
                    .recording_gaps
                    .iter()
                    .any(|g| g.reason == RecordingGapReason::MissingCloseMarker));
            }
        }

        #[test]
        fn empty_writer_close_emits_no_recorder_close_and_0600_tightens_existing_file() {
            let td = TempDirGuard::new("empty-perm");
            let run_dir = td.path.join("run-ep");
            fs::create_dir_all(&run_dir).ok();
            let base = run_dir.join("state-stream-frames.jsonl");
            // 1. Empty writer close() must NOT write a stray recorder_close file
            let mut w0 = match JournalDiskWriter::open(JournalDiskWriterConfig::new(
                base.clone(),
                run_dir.clone(),
            )) {
                Ok(w) => w,
                Err(e) => {
                    assert!(e.is_empty(), "unexpected open error: {e}");
                    return;
                }
            };
            let m0 = w0.close(1000);
            assert!(!m0.wrote_close_marker);
            assert!(!base.exists());

            // 2. Pre-existing 0644 file gets tightened to 0600 on open/write
            let _ = File::create(&base);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&base, fs::Permissions::from_mode(0o644));
            }
            let mut w1 = match JournalDiskWriter::open(JournalDiskWriterConfig::new(
                base.clone(),
                run_dir,
            )) {
                Ok(w) => w,
                Err(e) => {
                    assert!(e.is_empty(), "unexpected open error: {e}");
                    return;
                }
            };
            assert_eq!(
                w1.enqueue_record(&make_frame_node(1, false, 1), 1000),
                Ok(true)
            );
            let m1 = w1.close(1005);
            assert!(m1.wrote_close_marker);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = fs::metadata(&base).map(|m| m.permissions().mode() & 0o777);
                assert_eq!(mode.ok(), Some(0o600));
            }
        }

        #[test]
        fn not_run_amount_hygiene_scrubbed_before_disk_write() {
            let td = TempDirGuard::new("not-run-hygiene");
            let run_dir = td.path.join("run-nr");
            fs::create_dir_all(&run_dir).ok();
            let base = run_dir.join("state-stream-frames.jsonl");
            let mut w = match JournalDiskWriter::open(JournalDiskWriterConfig::new(
                base.clone(),
                run_dir,
            )) {
                Ok(w) => w,
                Err(e) => {
                    assert!(e.is_empty(), "unexpected open error: {e}");
                    return;
                }
            };
            let lc = CoreNode::Object(vec![
                ("type".into(), CoreNode::Str("frame_lifecycle".into())),
                ("streamName".into(), CoreNode::Str("bombora".into())),
                ("connectionEpoch".into(), CoreNode::Int(1)),
                ("seq".into(), CoreNode::Int(1)),
                (
                    "lifecycleOutcome".into(),
                    CoreNode::Str("unsubmitted".into()),
                ),
                (
                    "recordingFacts".into(),
                    CoreNode::Object(vec![
                        ("r2Quotes".into(), CoreNode::Array(vec![])),
                        ("enumCandidates".into(), CoreNode::Array(vec![])),
                        (
                            "cycleExecutions".into(),
                            CoreNode::Array(vec![CoreNode::Object(vec![
                                ("cycleIndex".into(), CoreNode::Int(0)),
                                ("routeId".into(), CoreNode::Str("r0".into())),
                                ("edgeIds".into(), CoreNode::Array(vec![])),
                                ("flashToken".into(), CoreNode::Str("0x1".into())),
                                ("profitToken".into(), CoreNode::Str("0x1".into())),
                                ("mode".into(), CoreNode::Str("parametric".into())),
                                (
                                    "amounts".into(),
                                    CoreNode::Array(vec![CoreNode::Object(vec![
                                        ("amountInRaw".into(), CoreNode::Str("100".into())),
                                        ("status".into(), CoreNode::Str("not_run".into())),
                                        ("grossProfitWeth".into(), CoreNode::Str("0".into())),
                                        ("gasUsed".into(), CoreNode::Str("0".into())),
                                        ("estNetWei".into(), CoreNode::Str("0".into())),
                                    ])]),
                                ),
                            ])]),
                        ),
                    ]),
                ),
            ]);
            assert_eq!(w.enqueue_record(&lc, 1000), Ok(true));
            let _ = w.close(1005);
            let mut disk_text = String::new();
            if let Ok(f) = fs::File::open(&base) {
                let mut reader = BufReader::new(f);
                let mut line = String::new();
                while let Ok(n) = reader.read_line(&mut line) {
                    if n == 0 {
                        break;
                    }
                    disk_text.push_str(&line);
                    line.clear();
                }
            }
            assert!(!disk_text.contains("grossProfitWeth"));
            assert!(!disk_text.contains("gasUsed"));
            assert!(!disk_text.contains("estNetWei"));
        }

        #[test]
        fn p0_15_journal_actor_outer_queue_full_surfaces_gap_and_defers_dedup_marking() {
            use std::sync::{Arc, Condvar};

            struct GatedSink {
                inner: FileSegmentSink,
                gate: Arc<(Mutex<bool>, Condvar)>,
                entered_write: Arc<AtomicBool>,
            }
            impl JournalSegmentSink for GatedSink {
                fn open_segment(&mut self, path: &Path) -> io::Result<()> {
                    self.inner.open_segment(path)
                }
                fn write_record(&mut self, bytes: &[u8]) -> io::Result<()> {
                    self.entered_write.store(true, Ordering::Release);
                    let mut open = lock_ok(&self.gate.0);
                    while !*open {
                        open = self
                            .gate
                            .1
                            .wait(open)
                            .unwrap_or_else(|e| e.into_inner());
                    }
                    drop(open);
                    self.inner.write_record(bytes)
                }
                fn flush_segment(&mut self) -> io::Result<()> {
                    self.inner.flush_segment()
                }
            }

            let td = TempDirGuard::new("p015-outer-full");
            let run_dir = td.path.join("run-p015");
            fs::create_dir_all(&run_dir).ok();
            let base = run_dir.join("state-stream-frames.jsonl");
            let mut cfg = JournalDiskWriterConfig::new(base.clone(), run_dir);
            cfg.run_id = Some("p015".into());
            let gate = Arc::new((Mutex::new(false), Condvar::new()));
            let entered = Arc::new(AtomicBool::new(false));
            let sink = Box::new(GatedSink {
                inner: FileSegmentSink::new(),
                gate: Arc::clone(&gate),
                entered_write: Arc::clone(&entered),
            });
            let actor = match JournalActor::open_with_capacity_and_sink(cfg, 2, sink) {
                Ok(a) => a,
                Err(e) => {
                    assert!(e.is_empty(), "open actor failed: {e}");
                    return;
                }
            };
            // Send 1 frame + 64 batch items or wait for flush timeout so the worker blocks inside GatedSink.
            assert!(actor.send_frame("bombora", 1, 1, make_frame_node(1, false, 0), 1000));
            let wait_t0 = std::time::Instant::now();
            while !entered.load(Ordering::Acquire) && wait_t0.elapsed() < Duration::from_secs(2) {
                thread::sleep(Duration::from_millis(5));
            }
            assert!(entered.load(Ordering::Acquire));

            // Fill the 2-slot outer channel completely while worker is blocked in write_record.
            assert!(actor.send_frame("bombora", 1, 2, make_frame_node(2, false, 0), 1001));
            assert!(actor.send_frame("bombora", 1, 3, make_frame_node(3, false, 0), 1002));

            // Next sends MUST hit Full, return false, record outer drop, and NOT poison dedup trackers!
            let lc_node = CoreNode::Object(vec![
                ("type".into(), CoreNode::Str("frame_lifecycle".into())),
                ("streamName".into(), CoreNode::Str("bombora".into())),
                ("connectionEpoch".into(), CoreNode::Int(1)),
                ("seq".into(), CoreNode::Int(1)),
                ("lifecycleOutcome".into(), CoreNode::Str("evaluated".into())),
            ]);
            let sub_node = CoreNode::Object(vec![
                ("type".into(), CoreNode::Str("frame_submitted_mark".into())),
                ("streamName".into(), CoreNode::Str("bombora".into())),
                ("connectionEpoch".into(), CoreNode::Int(1)),
                ("targetBlock".into(), CoreNode::Int(200)),
                ("parentBlock".into(), CoreNode::Int(199)),
                (
                    "parentBlockHash".into(),
                    CoreNode::Str(format!("0x{}", "a1".repeat(32))),
                ),
                ("seq".into(), CoreNode::Int(1)),
                ("submitted".into(), CoreNode::Bool(true)),
                ("submissionId".into(), CoreNode::Str("sub-1".into())),
            ]);
            assert!(!actor.send_frame("bombora", 1, 4, make_frame_node(4, false, 0), 1003));
            assert!(!actor.send_terminal_lifecycle_once("bombora", 1, 1, lc_node.clone(), 1004));
            assert!(!actor.send_submitted_mark_once("bombora", 1, 1, "sub-1", sub_node.clone(), 1005));

            // Live metrics MUST immediately surface the outer drops without blocking!
            let live_m = actor.metrics();
            assert!(live_m.as_ref().is_some_and(|m| m.outer_dropped == 3 && m.has_any_gap && !m.outer_gap_ranges.is_empty()));

            // Unblock the sink -> retry lifecycle & submitted mark MUST succeed because failed sends did NOT claim dedup!
            {
                let mut open = lock_ok(&gate.0);
                *open = true;
                gate.1.notify_all();
            }
            actor.flush_sync();
            assert!(actor.send_terminal_lifecycle_once("bombora", 1, 1, lc_node, 1010));
            assert!(actor.send_submitted_mark_once("bombora", 1, 1, "sub-1", sub_node, 1011));
            // Second attempt is deduplicated now that the first succeeded!
            assert!(!actor.send_terminal_lifecycle_once(
                "bombora",
                1,
                1,
                CoreNode::Object(vec![
                    ("type".into(), CoreNode::Str("frame_lifecycle".into())),
                    ("streamName".into(), CoreNode::Str("bombora".into())),
                    ("connectionEpoch".into(), CoreNode::Int(1)),
                    ("seq".into(), CoreNode::Int(1)),
                    ("lifecycleOutcome".into(), CoreNode::Str("evaluated".into())),
                ]),
                1012
            ));

            let fin = actor.close(1020);
            assert!(fin.as_ref().is_some_and(|m| {
                m.closed
                    && m.outer_dropped == 3
                    && m.dropped >= 3
                    && m.has_any_gap
                    && m.wrote_close_marker
                    && !m.outer_gap_ranges.is_empty()
                    && m.recorded_lifecycle_events >= 1
                    && m.recorded_submitted_marks >= 1
            }));

            // Cold disk readback MUST report incomplete_unknown + unclean close marker!
            let parsed = read_journal_segments(&base, StreamParserOptions::default(), 2000).ok();
            assert!(parsed.is_some());
            if let Some(p) = parsed {
                assert_eq!(p.completeness_status, "incomplete_unknown");
                assert!(p.close_marker.as_ref().is_some_and(|c| !c.clean && c.queue_dropped >= 3));
                assert!(p.recording_gaps.iter().any(|g| g.reason == RecordingGapReason::QueueFull));
            }
        }

        #[test]
        fn p0_15_record_external_gap_forces_unclean_close_and_incomplete_readback() {
            let td = TempDirGuard::new("p015-ext-gap");
            let run_dir = td.path.join("run-ext");
            fs::create_dir_all(&run_dir).ok();
            let base = run_dir.join("state-stream-frames.jsonl");
            let mut cfg = JournalDiskWriterConfig::new(base.clone(), run_dir);
            cfg.run_id = Some("p015-ext".into());
            let actor = match JournalActor::open(cfg) {
                Ok(a) => a,
                Err(e) => {
                    assert!(e.is_empty(), "open actor failed: {e}");
                    return;
                }
            };
            assert!(actor.send_frame("bombora", 1, 1, make_frame_node(1, false, 0), 1000));
            actor.record_external_gap(2, "shutdown_tsfn_drain_timeout", 1010);
            let live = actor.metrics();
            assert!(live.as_ref().is_some_and(|m| {
                m.has_any_gap
                    && m.outer_dropped == 2
                    && m.outer_gap_ranges.iter().any(|g| {
                        g.reason == RecordingGapReason::UncleanClose
                            && g.error_message.as_deref() == Some("shutdown_tsfn_drain_timeout")
                            && g.lost_count == 2
                    })
            }));
            let fin = actor.close(1020);
            assert!(fin.as_ref().is_some_and(|m| {
                m.closed && m.wrote_close_marker && m.has_any_gap && m.outer_dropped == 2
            }));
            let parsed = read_journal_segments(&base, StreamParserOptions::default(), 2000).ok();
            assert!(parsed.is_some());
            if let Some(p) = parsed {
                assert_eq!(p.completeness_status, "incomplete_unknown");
                assert!(p.close_marker.as_ref().is_some_and(|c| !c.clean && c.queue_dropped >= 2));
                assert!(p.recording_gaps.iter().any(|g| {
                    g.reason == RecordingGapReason::UncleanClose
                        && g.error_message.as_deref() == Some("shutdown_tsfn_drain_timeout")
                }));
            }
        }

        #[test]
        fn p0_16_bounded_stdout_logger_close_full_queue_terminates_without_deadlock() {
            use std::sync::{Arc, Condvar};

            struct GatedWriter {
                gate: Arc<(Mutex<bool>, Condvar)>,
                entered: Arc<AtomicBool>,
                out: Arc<Mutex<Vec<u8>>>,
            }
            impl Write for GatedWriter {
                fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                    self.entered.store(true, Ordering::Release);
                    let mut open = lock_ok(&self.gate.0);
                    while !*open {
                        open = self
                            .gate
                            .1
                            .wait(open)
                            .unwrap_or_else(|e| e.into_inner());
                    }
                    drop(open);
                    lock_ok(&self.out).extend_from_slice(buf);
                    Ok(buf.len())
                }
                fn flush(&mut self) -> io::Result<()> {
                    Ok(())
                }
            }

            let gate = Arc::new((Mutex::new(false), Condvar::new()));
            let entered = Arc::new(AtomicBool::new(false));
            let out = Arc::new(Mutex::new(Vec::<u8>::new()));
            let logger = match BoundedStdoutLogger::spawn_with_writer(
                4,
                Box::new(GatedWriter {
                    gate: Arc::clone(&gate),
                    entered: Arc::clone(&entered),
                    out: Arc::clone(&out),
                }),
            ) {
                Ok(l) => Arc::new(l),
                Err(e) => {
                    assert!(e.is_empty(), "spawn logger failed: {e}");
                    return;
                }
            };
            logger.try_log_line("line-0".into());
            let t0 = std::time::Instant::now();
            while !entered.load(Ordering::Acquire) && t0.elapsed() < Duration::from_secs(2) {
                thread::sleep(Duration::from_millis(5));
            }
            assert!(entered.load(Ordering::Acquire));

            // Saturate all 4 slots + overflow 6 extra lines while worker is blocked.
            for i in 1..=10 {
                logger.try_log_line(format!("line-{i}"));
            }
            let (written, dropped) = logger.counts();
            assert_eq!(written, 5);
            assert_eq!(dropped, 6);

            // Invoke close() while queue is 100% full, then release writer gate -> MUST terminate cleanly!
            let logger_c = Arc::clone(&logger);
            let done = Arc::new(AtomicBool::new(false));
            let done_c = Arc::clone(&done);
            let closer = thread::spawn(move || {
                logger_c.close();
                done_c.store(true, Ordering::Release);
            });
            thread::sleep(Duration::from_millis(20));
            {
                let mut open = lock_ok(&gate.0);
                *open = true;
                gate.1.notify_all();
            }
            let wait_close = std::time::Instant::now();
            while !done.load(Ordering::Acquire) && wait_close.elapsed() < Duration::from_secs(3) {
                thread::sleep(Duration::from_millis(5));
            }
            assert!(done.load(Ordering::Acquire), "BoundedStdoutLogger::close deadlocked on full queue");
            let _ = closer.join();
            let text = String::from_utf8_lossy(&lock_ok(&out)).into_owned();
            assert!(text.contains("line-0\n") && text.contains("line-4\n"));
        }
    }
}

#[cfg(test)]
mod core_tests {
    use super::core::*;

    #[test]
    fn segment_path_and_4digit_regex_matching() {
        assert_eq!(
            segment_path("state-stream-frames.jsonl", 0.0),
            "state-stream-frames.jsonl"
        );
        assert_eq!(
            segment_path("state-stream-frames.jsonl", 1.0),
            "state-stream-frames.0001.jsonl"
        );
        assert_eq!(
            segment_path("state-stream-frames.jsonl", 12345.0),
            "state-stream-frames.12345.jsonl"
        );
        assert_eq!(
            parse_segment_index_from_filename(
                "state-stream-frames.jsonl",
                "state-stream-frames.jsonl"
            ),
            Some(0)
        );
        assert_eq!(
            parse_segment_index_from_filename(
                "state-stream-frames.jsonl",
                "state-stream-frames.0001.jsonl"
            ),
            Some(1)
        );
        assert_eq!(
            parse_segment_index_from_filename(
                "state-stream-frames.jsonl",
                "state-stream-frames.10000.jsonl"
            ),
            Some(10000)
        );
        assert_eq!(
            parse_segment_index_from_filename(
                "state-stream-frames.jsonl",
                "state-stream-frames.001.jsonl"
            ),
            None
        );
        assert_eq!(
            parse_segment_index_from_filename(
                "state-stream-frames.jsonl",
                "state-stream-frames.0000.jsonl"
            ),
            None
        );
    }

    #[test]
    fn wave_c_strict_parser_all_record_types_zero_fallthrough_and_p0_c9() {
        let h = format!("0x{}", "a1".repeat(32));
        let lines = ["{\"type\":\"policy\",\"streamName\":\"bombora\",\"policy\":{\"evalTimeoutMs\":280}}".to_string(),
            "{\"type\":\"stream_connectivity\",\"streamName\":\"bombora\",\"connectionEpoch\":1,\"connected\":true,\"reason\":\"ws_open\",\"receivedAtMs\":1000}".to_string(),
            format!(
                "{{\"type\":\"frame_keepalive\",\"streamName\":\"bombora\",\"connectionEpoch\":1,\"seq\":1,\"receivedAtMs\":1005,\"earliestExpiresAtMs\":2505,\"stateDiffDigest\":\"0x{}\"}}",
                "bb".repeat(32)
            ),
            format!(
                "{{\"type\":\"frame\",\"parentBlock\":99,\"parentBlockHash\":\"{h}\",\"streamName\":\"bombora\",\"connectionEpoch\":1,\"seq\":1,\"frame\":{{\"streamName\":\"bombora\",\"connectionEpoch\":1,\"seq\":1,\"targetBlock\":100,\"receivedAtMs\":1001,\"earliestExpiresAtMs\":2501,\"mergedStateDiff\":{{\"0x1111111111111111111111111111111111111111\":{{\"0x01\":\"0x02\"}}}}}}}}"
            ),
            "{\"type\":\"frame_lifecycle\",\"streamName\":\"bombora\",\"connectionEpoch\":1,\"seq\":1,\"targetBlock\":100,\"lifecycleOutcome\":\"submitted\",\"recordingFacts\":{\"r2Quotes\":[{\"edgeId\":\"e1\",\"source\":\"capped\",\"witnessedSlotCount\":7}],\"enumTable\":[{\"edgeId\":\"e1\",\"role\":\"active\",\"status\":\"admitted\"},{\"edgeId\":\"e2\",\"role\":\"passive\",\"status\":\"dropped_unvalued\"}],\"enumCandidates\":[],\"cycleExecutions\":[{\"cycleIndex\":0,\"routeId\":\"r0\",\"edgeIds\":[\"e1\"],\"flashToken\":\"0x1\",\"profitToken\":\"0x1\",\"mode\":\"parametric\",\"fundingGroupCount\":2,\"amounts\":[{\"amountInRaw\":\"100\",\"status\":\"ok\",\"grossProfitWeth\":\"50\",\"phase\":\"coarse\"},{\"amountInRaw\":\"200\",\"status\":\"not_run\",\"grossProfitWeth\":\"0\",\"phase\":\"whale\"}]}],\"compilation\":{\"actualCompiles\":1,\"templateReuses\":2,\"batchFallbacks\":0,\"perCycleFallbacks\":0},\"selfHeal\":{\"triggeredEdges\":[\"e9\"],\"forceRefreshCount\":1,\"epoch\":3}}}".to_string(),
            format!(
                "{{\"type\":\"frame_submitted_mark\",\"streamName\":\"bombora\",\"connectionEpoch\":1,\"targetBlock\":100,\"parentBlock\":99,\"parentBlockHash\":\"{h}\",\"seq\":1,\"submitted\":true,\"submissionId\":\"s1\",\"wave\":1}}"
            ),
            "{\"type\":\"recorder_close\",\"finalSegmentIndex\":0,\"recordedFrames\":1,\"recordedUnparentedFrames\":0,\"recordedSubmittedFrames\":1,\"recordedSubmittedMarks\":1,\"recordedLifecycleEvents\":1,\"writeErrors\":0,\"queueDropped\":0,\"clean\":true,\"closedAtMs\":2000}".to_string()];
        let mut p = JournalStreamParser::new(StreamParserOptions::default(), 2000);
        p.feed_string(&lines.join("\n"), None, 0);
        let out = p.finalize();
        assert_eq!(out.completeness_status, "complete");
        assert_eq!(out.stats.connectivity_lines, 1);
        assert_eq!(out.stats.keepalive_lines, 1);
        assert_eq!(out.stats.duplicate_frames_skipped, 0);
        assert_eq!(out.stats.malformed_lines, 0);

        // P0-C9: malformed mergedStateDiff fails closed (never silent default `{}`),
        // correlation_gap is recognized, and illegal dynamic_rfq_executions is rejected.
        let bad_lines = [
            format!("{{\"type\":\"frame\",\"parentBlock\":99,\"parentBlockHash\":\"{h}\",\"streamName\":\"bombora\",\"connectionEpoch\":1,\"seq\":2,\"frame\":{{\"streamName\":\"bombora\",\"connectionEpoch\":1,\"seq\":2,\"targetBlock\":100,\"receivedAtMs\":1001,\"earliestExpiresAtMs\":2501,\"mergedStateDiff\":\"corrupt\"}}}}"),
            "{\"type\":\"correlation_gap\",\"streamName\":\"bombora\",\"lostCount\":1,\"timestampMs\":1010}".to_string(),
            "{\"type\":\"dynamic_rfq_executions\",\"streamName\":\"bombora\"}".to_string(),
        ];
        let mut p2 = JournalStreamParser::new(StreamParserOptions::default(), 2000);
        p2.feed_string(&bad_lines.join("\n"), None, 0);
        let out2 = p2.finalize();
        assert_eq!(out2.completeness_status, "incomplete_unknown");
        assert_eq!(out2.stats.malformed_lines, 2);
        assert_eq!(out2.stats.gap_marker_lines, 1);
        assert!(out2
            .recording_gaps
            .iter()
            .any(|g| g.reason == RecordingGapReason::MissingCorrelationEpoch));
        assert!(out2
            .recording_gaps
            .iter()
            .any(|g| g.error_message.as_deref() == Some("invalid_merged_state_diff")));
        assert!(out2
            .recording_gaps
            .iter()
            .any(|g| g.error_message.as_deref()
                == Some("unsupported_record_type:dynamic_rfq_executions")));
    }

    #[test]
    fn ssfb_bounds_check_prevents_oom_and_decodes_valid_payload() {
        // Malicious payload claiming 0xFFFF_FFFF events with 0 trailing bytes -> rejected before Vec::with_capacity!
        let mut bad = Vec::new();
        bad.extend_from_slice(BIN_REPLAY_MAGIC);
        bad.extend_from_slice(&1u16.to_le_bytes());
        bad.extend_from_slice(&0u16.to_le_bytes());
        bad.extend_from_slice(&0u64.to_le_bytes());
        bad.extend_from_slice(&1500u64.to_le_bytes());
        bad.extend_from_slice(&7u16.to_le_bytes());
        bad.extend_from_slice(b"bombora");
        bad.extend_from_slice(&u32::MAX.to_le_bytes());
        let err = decode_binary_block_frames_payload(&bad);
        assert!(err.is_err());

        // Valid 1-event SSFB payload decodes cleanly.
        let mut ok = Vec::new();
        ok.extend_from_slice(BIN_REPLAY_MAGIC);
        ok.extend_from_slice(&1u16.to_le_bytes());
        ok.extend_from_slice(&7u16.to_le_bytes());
        ok.extend_from_slice(&1_700_000_000_000u64.to_le_bytes());
        ok.extend_from_slice(&1500u64.to_le_bytes());
        ok.extend_from_slice(&8u16.to_le_bytes());
        ok.extend_from_slice(b"titan-eu");
        ok.extend_from_slice(&1u32.to_le_bytes());
        ok.extend_from_slice(&1_700_000_000_123u64.to_le_bytes());
        let raw_ev = b"{\"seq\":1}";
        ok.extend_from_slice(&(raw_ev.len() as u32).to_le_bytes());
        ok.extend_from_slice(raw_ev);
        let decoded = decode_binary_block_frames_payload(&ok).ok();
        assert!(decoded.is_some());
        if let Some(d) = decoded {
            assert_eq!(d.stream_name, "titan-eu");
            assert_eq!(d.now_ms, Some(1_700_000_000_000));
            assert!(d.wall_clock_1x && d.evaluate && d.strict_wire_protocol);
            assert_eq!(
                d.events,
                vec![(1_700_000_000_123, "{\"seq\":1}".to_string())]
            );
        }
    }

    #[test]
    fn dual_pool_retention_ordinary_saturation_never_evicts_submitted() {
        let mut pool = DualPoolRetentionState::new(DualPoolRetentionConfig {
            ordinary_max_items: 2,
            ordinary_max_bytes: 1024,
            submitted_max_items: 4,
            submitted_max_bytes: 2048,
        });
        assert_eq!(
            pool.try_admit(false, false, 600),
            DualPoolAdmission::Admitted
        );
        assert_eq!(
            pool.try_admit(false, false, 600),
            DualPoolAdmission::RejectedOrdinaryPoolFull
        );
        assert_eq!(pool.counters.ordinary_dropped, 1);
        // Submitted pool remains 100% intact with dedicated quota despite saturated ordinary pool.
        assert_eq!(
            pool.try_admit(true, false, 1000),
            DualPoolAdmission::Admitted
        );
        assert_eq!(
            pool.try_admit(true, false, 1000),
            DualPoolAdmission::Admitted
        );
        assert_eq!(pool.counters.submitted_dropped, 0);
        assert_eq!(pool.counters.submitted_queued_items, 2);
    }

    #[test]
    fn dynamic_rfq_merges_into_lifecycle_recording_facts_and_strips_not_run_profit() {
        let mut facts = RecordedEvaluationFacts {
            r2_quotes: vec![],
            enum_table: None,
            enum_candidates: vec![],
            cycle_executions: vec![RecordedCycleExecutionFact {
                cycle_index: 0,
                route_id: "warm-0".into(),
                edge_ids: vec!["e1".into()],
                flash_token: "0x1".into(),
                profit_token: "0x1".into(),
                mode: RecordedCycleMode::Parametric,
                funding_group_count: Some(1),
                amounts: vec![],
            }],
            compilation: None,
            self_heal: None,
        };
        facts.merge_dynamic_rfq_executions(vec![RecordedCycleExecutionFact {
            cycle_index: 0,
            route_id: "rfq-1".into(),
            edge_ids: vec!["rfq-e1".into()],
            flash_token: "0x1".into(),
            profit_token: "0x1".into(),
            mode: RecordedCycleMode::DirectBatch,
            funding_group_count: Some(2),
            amounts: vec![RecordedCycleAmountFact {
                amount_in_raw: "1000".into(),
                status: RecordedAmountExecutionStatus::NotRun,
                gross_profit_weth: Some("0".into()),
                gas_used: Some("0".into()),
                est_net_wei: Some("0".into()),
                phase: Some(RecordedAmountPhase::Coarse),
                reason: Some("deadline".into()),
            }],
        }]);
        assert_eq!(facts.cycle_executions.len(), 2);
        assert_eq!(facts.cycle_executions[1].cycle_index, 1);
        assert_eq!(facts.cycle_executions[1].amounts[0].gross_profit_weth, None);
    }
}
