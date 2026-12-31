//! Architecture-independent 7-Checkpoint (`CP-1..CP-5`) audit contracts (`cp-audit-v1`).
//!
//! Decouples live/dry-run audit observability from internal engine refactors by fixing a flat,
//! uniform JSONL schema (`checkpoints.jsonl`) across all 7 opportunity sources:
//! `state-stream`, `public-mempool`, `mev-share`, `servo`, `mev-blocker`, `block-scan`, and `claim`.
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`
//! - Zero `SystemTime::now()` calls
//! - Zero runtime `.unwrap()` / `.expect()`

#![forbid(unsafe_code)]

use std::fmt;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::feeds::{OpportunitySource, OrderflowStreamKind};

/// Canonical schema version stamped on every [`CheckpointRecordV1`] line in `checkpoints.jsonl`.
pub const CHECKPOINT_AUDIT_SCHEMA_VERSION: &str = "cp-audit-v1";

/// Canonical filename for the checkpoint audit JSONL stream inside `<run_dir>`.
pub const CHECKPOINTS_JSONL_FILENAME: &str = "checkpoints.jsonl";

fn default_checkpoint_schema_version() -> String {
    CHECKPOINT_AUDIT_SCHEMA_VERSION.to_string()
}

/// Architecture-independent production pipeline checkpoint boundary (`CP-1..CP-5`).
///
/// (`CP-0` is on-chain ground truth scanned offline from local Reth; `CP-6` is offline real-Reth
/// deployed `BotVM v5` counterfactual verification.)
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub enum CheckpointKind {
    #[serde(rename = "CP-1")]
    Cp1Ingress,
    #[serde(rename = "CP-2")]
    Cp2Quotes,
    #[serde(rename = "CP-3")]
    Cp3EnumSeats,
    #[serde(rename = "CP-4")]
    Cp4SettleBid,
    #[serde(rename = "CP-5")]
    Cp5SubmitReceipt,
}

/// All 5 production checkpoint boundaries in strict pipeline order (`CP-1..CP-5`).
pub const ALL_CHECKPOINT_KINDS: [CheckpointKind; 5] = [
    CheckpointKind::Cp1Ingress,
    CheckpointKind::Cp2Quotes,
    CheckpointKind::Cp3EnumSeats,
    CheckpointKind::Cp4SettleBid,
    CheckpointKind::Cp5SubmitReceipt,
];

impl CheckpointKind {
    #[inline]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Cp1Ingress => "CP-1",
            Self::Cp2Quotes => "CP-2",
            Self::Cp3EnumSeats => "CP-3",
            Self::Cp4SettleBid => "CP-4",
            Self::Cp5SubmitReceipt => "CP-5",
        }
    }
}

impl fmt::Display for CheckpointKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Execution mode stamped onto every checkpoint record (`"live" | "dryrun"`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub enum CheckpointRunMode {
    #[serde(rename = "live")]
    Live,
    #[serde(rename = "dryrun")]
    DryRun,
}

impl CheckpointRunMode {
    #[inline]
    pub const fn from_is_dry_run(is_dry_run: bool) -> Self {
        if is_dry_run {
            Self::DryRun
        } else {
            Self::Live
        }
    }

    #[inline]
    pub const fn is_dry_run(self) -> bool {
        matches!(self, Self::DryRun)
    }

    #[inline]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Live => "live",
            Self::DryRun => "dryrun",
        }
    }
}

impl fmt::Display for CheckpointRunMode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Uniform canonical source classification covering ALL 7 opportunity channels.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CheckpointSource {
    StateStream,
    PublicMempool,
    MevShare,
    Servo,
    MevBlocker,
    BlockScan,
    Claim,
}

/// All 7 canonical [`CheckpointSource`] variants.
pub const ALL_CHECKPOINT_SOURCES: [CheckpointSource; 7] = [
    CheckpointSource::StateStream,
    CheckpointSource::PublicMempool,
    CheckpointSource::MevShare,
    CheckpointSource::Servo,
    CheckpointSource::MevBlocker,
    CheckpointSource::BlockScan,
    CheckpointSource::Claim,
];

impl CheckpointSource {
    /// Canonical lowercase kebab-case wire string.
    #[inline]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::StateStream => "state-stream",
            Self::PublicMempool => "public-mempool",
            Self::MevShare => "mev-share",
            Self::Servo => "servo",
            Self::MevBlocker => "mev-blocker",
            Self::BlockScan => "block-scan",
            Self::Claim => "claim",
        }
    }

    /// Lossily parses a source or stream name (kebab-case, snake_case, uppercase, or venue/stream
    /// labels such as `"titan-eu"` / `"bombora"` / `"titan-servo"`) into a canonical
    /// [`CheckpointSource`]. Unrecognized names fall back deterministically to
    /// [`CheckpointSource::BlockScan`].
    pub fn from_str_lossy(raw: &str) -> Self {
        let norm = raw.trim().to_ascii_lowercase().replace('_', "-");
        match norm.as_str() {
            "state-stream" | "statestream" | "propamm" | "prop-amm" | "titan" | "bombora" => {
                Self::StateStream
            }
            "public-mempool" | "publicmempool" | "mempool" | "txpool" | "simulated-call" => {
                Self::PublicMempool
            }
            "mev-share" | "mevshare" | "flashbots-mev-share" => Self::MevShare,
            "servo" | "titan-servo" | "servo-ofa" => Self::Servo,
            "mev-blocker" | "mevblocker" => Self::MevBlocker,
            "block-scan" | "blockscan" | "tob" | "block-scan-tob" => Self::BlockScan,
            "claim" | "claims" | "claim-scan" => Self::Claim,
            _ => {
                if norm.contains("mev-share") || norm.contains("mevshare") {
                    Self::MevShare
                } else if norm.contains("mev-blocker") || norm.contains("mevblocker") {
                    Self::MevBlocker
                } else if norm.contains("servo") {
                    Self::Servo
                } else if norm.contains("mempool") || norm.contains("txpool") {
                    Self::PublicMempool
                } else if norm.contains("claim") {
                    Self::Claim
                } else if norm.contains("block-scan") || norm.contains("blockscan") {
                    Self::BlockScan
                } else if norm.starts_with("titan")
                    || norm.starts_with("bombora")
                    || norm.contains("state-stream")
                    || norm.contains("statestream")
                    || norm.contains("public-atomic")
                {
                    Self::StateStream
                } else {
                    Self::BlockScan
                }
            }
        }
    }
}

impl fmt::Display for CheckpointSource {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl From<OpportunitySource> for CheckpointSource {
    #[inline]
    fn from(source: OpportunitySource) -> Self {
        match source {
            OpportunitySource::StateStream => Self::StateStream,
            OpportunitySource::PublicMempool => Self::PublicMempool,
            OpportunitySource::MevShare => Self::MevShare,
            OpportunitySource::Servo => Self::Servo,
            OpportunitySource::MevBlocker => Self::MevBlocker,
            OpportunitySource::BlockScan => Self::BlockScan,
            OpportunitySource::Claim => Self::Claim,
        }
    }
}

impl From<OrderflowStreamKind> for CheckpointSource {
    #[inline]
    fn from(kind: OrderflowStreamKind) -> Self {
        match kind {
            OrderflowStreamKind::StateStream => Self::StateStream,
            OrderflowStreamKind::PublicMempool => Self::PublicMempool,
            OrderflowStreamKind::MevShare => Self::MevShare,
            OrderflowStreamKind::Servo => Self::Servo,
            OrderflowStreamKind::MevBlocker => Self::MevBlocker,
            OrderflowStreamKind::Claim => Self::Claim,
        }
    }
}

/// Flat, strongly-typed, architecture-independent checkpoint event (`schema_version = "cp-audit-v1"`).
///
/// Serialized as compact single-line JSON (`skip_serializing_if = "Option::is_none"`) into
/// `<run_dir>/checkpoints.jsonl` across all 7 sources and `CP-1..CP-5`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CheckpointRecordV1 {
    #[serde(default = "default_checkpoint_schema_version")]
    pub schema_version: String,
    pub checkpoint: CheckpointKind,

    // Identity & timing
    pub ts_ms: u64,
    pub block_number: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot_offset_ms: Option<i64>,
    pub binary_git_sha: String,
    pub mode: CheckpointRunMode,
    pub source: CheckpointSource,
    pub stream_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
    /// Maker/pass slot identifier (`"slot0"` | `"slot1"` | `"passA"` | `"passB"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub maker_slot: Option<String>,

    // CP-1 (Ingress)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seen: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub victim_tx_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_raw_tx: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_sender_from: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub maker_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state_diff_slot_matched: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drop_reason: Option<String>,

    // CP-2 (Topology & Quotes)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub all_pools_in_catalog: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub missing_pools: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quoted_edges: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disabled_edges: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r2_probed_edges: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compiled_leg_ok: Option<bool>,

    // CP-3 (Enum & Seats)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cycle_enumerated: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cycles_found: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hop_count: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_into_seats: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seats_selected: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub all_rev_seats: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enum_ms: Option<f64>,

    // CP-4 (Sizing, Packing & Bid)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canonical_pools: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub amount_in_wei: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sim_gross_wei: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sim_gas_used: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sim_base_gas_wei: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sim_coinbase_bid_wei: Option<String>,
    /// Winner execution shape (`"single"` | `"packed_0x16"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub winner_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub packed_cycles: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub packed_makers: Option<Vec<String>>,
    /// C15.2: Black-box multi-chunk count (`Some(N)` when `N >= 2` beat single-call execution).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_count: Option<u8>,
    /// C15.1: Same-nonce scale-down safety rung basis points (e.g. `Some(3500)` for 35%).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scale_down_bps: Option<u16>,
    /// Raw hex-encoded BotVM transaction calldata (`"0x..."`) for real-Reth `CP-6` verification.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub calldata_hex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fail_or_revert_reason: Option<String>,

    // CP-5 (Submit, Timing, Overwrite & Receipt)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submitted: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_builders: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nonce: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replacement_uuid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replacement_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overwritten_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builder_accepted: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builder_error: Option<String>,
}

impl CheckpointRecordV1 {
    /// Constructs a compact [`CheckpointRecordV1`] with `schema_version = "cp-audit-v1"` and
    /// all optional checkpoint payload fields initialized to `None`.
    pub fn new(
        checkpoint: CheckpointKind,
        mode: CheckpointRunMode,
        source: CheckpointSource,
        ts_ms: u64,
        block_number: u64,
        binary_git_sha: impl Into<String>,
        stream_name: impl Into<String>,
    ) -> Self {
        Self {
            schema_version: CHECKPOINT_AUDIT_SCHEMA_VERSION.to_string(),
            checkpoint,
            ts_ms,
            block_number,
            slot_offset_ms: None,
            binary_git_sha: binary_git_sha.into(),
            mode,
            source,
            stream_name: stream_name.into(),
            seq: None,
            maker_slot: None,
            seen: None,
            victim_tx_hash: None,
            has_raw_tx: None,
            has_sender_from: None,
            maker_name: None,
            state_diff_slot_matched: None,
            drop_reason: None,
            all_pools_in_catalog: None,
            missing_pools: None,
            quoted_edges: None,
            disabled_edges: None,
            r2_probed_edges: None,
            compiled_leg_ok: None,
            cycle_enumerated: None,
            cycles_found: None,
            hop_count: None,
            selected_into_seats: None,
            seats_selected: None,
            all_rev_seats: None,
            enum_ms: None,
            canonical_pools: None,
            amount_in_wei: None,
            sim_gross_wei: None,
            sim_gas_used: None,
            sim_base_gas_wei: None,
            sim_coinbase_bid_wei: None,
            winner_kind: None,
            packed_cycles: None,
            packed_makers: None,
            chunk_count: None,
            scale_down_bps: None,
            calldata_hex: None,
            fail_or_revert_reason: None,
            submitted: None,
            channel: None,
            target_builders: None,
            nonce: None,
            replacement_uuid: None,
            replacement_seq: None,
            overwritten_by: None,
            http_status: None,
            builder_accepted: None,
            builder_error: None,
        }
    }

    /// Convenience constructor for a `CP-1` (Ingress) record.
    pub fn cp1_ingress(
        mode: CheckpointRunMode,
        source: CheckpointSource,
        ts_ms: u64,
        block_number: u64,
        binary_git_sha: impl Into<String>,
        stream_name: impl Into<String>,
    ) -> Self {
        Self::new(
            CheckpointKind::Cp1Ingress,
            mode,
            source,
            ts_ms,
            block_number,
            binary_git_sha,
            stream_name,
        )
    }

    /// Convenience constructor for a `CP-2` (Topology & Quotes) record.
    pub fn cp2_quotes(
        mode: CheckpointRunMode,
        source: CheckpointSource,
        ts_ms: u64,
        block_number: u64,
        binary_git_sha: impl Into<String>,
        stream_name: impl Into<String>,
    ) -> Self {
        Self::new(
            CheckpointKind::Cp2Quotes,
            mode,
            source,
            ts_ms,
            block_number,
            binary_git_sha,
            stream_name,
        )
    }

    /// Convenience constructor for a `CP-3` (Enum & Seats) record.
    pub fn cp3_enum_seats(
        mode: CheckpointRunMode,
        source: CheckpointSource,
        ts_ms: u64,
        block_number: u64,
        binary_git_sha: impl Into<String>,
        stream_name: impl Into<String>,
    ) -> Self {
        Self::new(
            CheckpointKind::Cp3EnumSeats,
            mode,
            source,
            ts_ms,
            block_number,
            binary_git_sha,
            stream_name,
        )
    }

    /// Convenience constructor for a `CP-4` (Sizing, Packing & Bid) record.
    pub fn cp4_settle_bid(
        mode: CheckpointRunMode,
        source: CheckpointSource,
        ts_ms: u64,
        block_number: u64,
        binary_git_sha: impl Into<String>,
        stream_name: impl Into<String>,
    ) -> Self {
        Self::new(
            CheckpointKind::Cp4SettleBid,
            mode,
            source,
            ts_ms,
            block_number,
            binary_git_sha,
            stream_name,
        )
    }

    /// Convenience constructor for a `CP-5` (Submit, Timing, Overwrite & Receipt) record.
    pub fn cp5_submit_receipt(
        mode: CheckpointRunMode,
        source: CheckpointSource,
        ts_ms: u64,
        block_number: u64,
        binary_git_sha: impl Into<String>,
        stream_name: impl Into<String>,
    ) -> Self {
        Self::new(
            CheckpointKind::Cp5SubmitReceipt,
            mode,
            source,
            ts_ms,
            block_number,
            binary_git_sha,
            stream_name,
        )
    }

    #[inline]
    pub fn with_seq(mut self, seq: u64) -> Self {
        self.seq = Some(seq);
        self
    }

    #[inline]
    pub fn with_maker_slot(mut self, maker_slot: impl Into<String>) -> Self {
        self.maker_slot = Some(maker_slot.into());
        self
    }

    #[inline]
    pub fn with_slot_offset_ms(mut self, slot_offset_ms: i64) -> Self {
        self.slot_offset_ms = Some(slot_offset_ms);
        self
    }

    #[inline]
    pub fn with_victim_tx_hash(mut self, victim_tx_hash: impl Into<String>) -> Self {
        self.victim_tx_hash = Some(victim_tx_hash.into());
        self
    }

    #[inline]
    pub fn with_drop_reason(mut self, drop_reason: impl Into<String>) -> Self {
        self.drop_reason = Some(drop_reason.into());
        self
    }

    #[inline]
    pub fn with_chunk_count(mut self, chunk_count: u8) -> Self {
        self.chunk_count = Some(chunk_count);
        self
    }

    #[inline]
    pub fn with_scale_down_bps(mut self, scale_down_bps: u16) -> Self {
        self.scale_down_bps = Some(scale_down_bps);
        self
    }
}

/// Architecture-independent, non-blocking checkpoint sink trait (`CP-1..CP-5`).
///
/// Defined in `mev-contracts` so `mev-submitter` (`wave_sink.rs`) can emit `CP-5` records
/// without taking a crate dependency on `mev-core`.
pub trait CheckpointAuditEmitter: Send + Sync {
    /// Enqueues a checkpoint record without blocking the caller thread.
    fn emit_checkpoint(&self, record: CheckpointRecordV1);

    /// Returns the run mode (`live | dryrun`) configured on this sink.
    fn checkpoint_run_mode(&self) -> CheckpointRunMode;

    /// Returns the compile-time binary git SHA configured on this sink.
    fn checkpoint_binary_git_sha(&self) -> String;
}

/// Lightweight closure-based callback handle for emitting [`CheckpointRecordV1`] across crate
/// boundaries (e.g. `mev-submitter::wave_sink`) without coupling to `mev-core`.
pub type CheckpointEmitCallback = Arc<dyn Fn(CheckpointRecordV1) + Send + Sync>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn c14_cp_schema_roundtrips_all_7_sources_and_5_checkpoints() {
        // 1. Verify all 7 sources serialize to exact canonical lowercase kebab-case names
        //    and roundtrip via serde, from_str_lossy, OpportunitySource, and OrderflowStreamKind.
        let expected_sources = [
            (CheckpointSource::StateStream, "state-stream"),
            (CheckpointSource::PublicMempool, "public-mempool"),
            (CheckpointSource::MevShare, "mev-share"),
            (CheckpointSource::Servo, "servo"),
            (CheckpointSource::MevBlocker, "mev-blocker"),
            (CheckpointSource::BlockScan, "block-scan"),
            (CheckpointSource::Claim, "claim"),
        ];
        assert_eq!(ALL_CHECKPOINT_SOURCES.len(), 7);
        for (src, wire) in expected_sources {
            assert_eq!(src.as_str(), wire);
            assert_eq!(src.to_string(), wire);
            let encoded = serde_json::to_string(&src).expect("serialize CheckpointSource");
            assert_eq!(encoded, format!("\"{wire}\""));
            let decoded: CheckpointSource =
                serde_json::from_str(&encoded).expect("deserialize CheckpointSource");
            assert_eq!(decoded, src);
            assert_eq!(CheckpointSource::from_str_lossy(wire), src);
            assert_eq!(
                CheckpointSource::from_str_lossy(&wire.replace('-', "_").to_ascii_uppercase()),
                src
            );
        }

        // Lossy stream/venue alias mapping checks (including titan-servo vs titan-eu precedence).
        assert_eq!(
            CheckpointSource::from_str_lossy("titan-eu"),
            CheckpointSource::StateStream
        );
        assert_eq!(
            CheckpointSource::from_str_lossy("bombora-us"),
            CheckpointSource::StateStream
        );
        assert_eq!(
            CheckpointSource::from_str_lossy("titan-servo"),
            CheckpointSource::Servo
        );
        assert_eq!(
            CheckpointSource::from_str_lossy("mempool"),
            CheckpointSource::PublicMempool
        );
        assert_eq!(
            CheckpointSource::from_str_lossy("MEV_SHARE"),
            CheckpointSource::MevShare
        );
        assert_eq!(
            CheckpointSource::from_str_lossy("mevblocker"),
            CheckpointSource::MevBlocker
        );
        assert_eq!(
            CheckpointSource::from_str_lossy("claims"),
            CheckpointSource::Claim
        );
        assert_eq!(
            CheckpointSource::from_str_lossy("block_scan"),
            CheckpointSource::BlockScan
        );

        // Conversions from OpportunitySource & OrderflowStreamKind.
        assert_eq!(
            CheckpointSource::from(OpportunitySource::StateStream),
            CheckpointSource::StateStream
        );
        assert_eq!(
            CheckpointSource::from(OpportunitySource::PublicMempool),
            CheckpointSource::PublicMempool
        );
        assert_eq!(
            CheckpointSource::from(OpportunitySource::MevShare),
            CheckpointSource::MevShare
        );
        assert_eq!(
            CheckpointSource::from(OpportunitySource::Servo),
            CheckpointSource::Servo
        );
        assert_eq!(
            CheckpointSource::from(OpportunitySource::MevBlocker),
            CheckpointSource::MevBlocker
        );
        assert_eq!(
            CheckpointSource::from(OpportunitySource::BlockScan),
            CheckpointSource::BlockScan
        );
        assert_eq!(
            CheckpointSource::from(OpportunitySource::Claim),
            CheckpointSource::Claim
        );
        assert_eq!(
            CheckpointSource::from(OrderflowStreamKind::MevBlocker),
            CheckpointSource::MevBlocker
        );

        // 2. Verify both run modes serialize as `"live"` and `"dryrun"`.
        assert_eq!(
            serde_json::to_string(&CheckpointRunMode::Live).expect("serialize live"),
            "\"live\""
        );
        assert_eq!(
            serde_json::to_string(&CheckpointRunMode::DryRun).expect("serialize dryrun"),
            "\"dryrun\""
        );
        assert_eq!(CheckpointRunMode::from_is_dry_run(false), CheckpointRunMode::Live);
        assert_eq!(CheckpointRunMode::from_is_dry_run(true), CheckpointRunMode::DryRun);

        // 3. Verify all 5 checkpoints serialize as `"CP-1".."CP-5"` and roundtrip with
        //    every checkpoint-specific field populated and unrelated None fields omitted.
        let expected_kinds = [
            (CheckpointKind::Cp1Ingress, "CP-1"),
            (CheckpointKind::Cp2Quotes, "CP-2"),
            (CheckpointKind::Cp3EnumSeats, "CP-3"),
            (CheckpointKind::Cp4SettleBid, "CP-4"),
            (CheckpointKind::Cp5SubmitReceipt, "CP-5"),
        ];
        assert_eq!(ALL_CHECKPOINT_KINDS.len(), 5);
        for (kind, wire) in expected_kinds {
            assert_eq!(kind.as_str(), wire);
            assert_eq!(
                serde_json::to_string(&kind).expect("serialize CheckpointKind"),
                format!("\"{wire}\"")
            );
        }

        let mut cp1 = CheckpointRecordV1::cp1_ingress(
            CheckpointRunMode::Live,
            CheckpointSource::MevShare,
            1_798_500_000_001,
            26_738_706,
            "c0584766696d",
            "mev-share",
        )
        .with_seq(5769)
        .with_maker_slot("passB")
        .with_slot_offset_ms(-420)
        .with_victim_tx_hash(
            "0x2db14d2000000000000000000000000000000000000000000000000000000000",
        );
        cp1.seen = Some(true);
        cp1.has_raw_tx = Some(false);
        cp1.has_sender_from = Some(true);
        cp1.maker_name = Some("Goliath".to_string());
        cp1.state_diff_slot_matched = Some(true);
        cp1.drop_reason = Some("none".to_string());

        let mut cp2 = CheckpointRecordV1::cp2_quotes(
            CheckpointRunMode::DryRun,
            CheckpointSource::StateStream,
            1_798_500_000_002,
            26_738_710,
            "c0584766696d",
            "titan-eu",
        )
        .with_seq(2539)
        .with_maker_slot("slot1");
        cp2.all_pools_in_catalog = Some(false);
        cp2.missing_pools = Some(vec!["0x00b9edc1".to_string()]);
        cp2.quoted_edges = Some(95_581);
        cp2.disabled_edges = Some(vec!["edge-disabled-1".to_string()]);
        cp2.r2_probed_edges = Some(14);
        cp2.compiled_leg_ok = Some(true);

        let mut cp3 = CheckpointRecordV1::cp3_enum_seats(
            CheckpointRunMode::DryRun,
            CheckpointSource::PublicMempool,
            1_798_500_000_003,
            26_738_710,
            "c0584766696d",
            "public-mempool",
        )
        .with_seq(101)
        .with_maker_slot("passA");
        cp3.cycle_enumerated = Some(true);
        cp3.cycles_found = Some(42);
        cp3.hop_count = Some(3);
        cp3.selected_into_seats = Some(true);
        cp3.seats_selected = Some(28);
        cp3.all_rev_seats = Some(2);
        cp3.enum_ms = Some(1.75);

        let mut cp4 = CheckpointRecordV1::cp4_settle_bid(
            CheckpointRunMode::Live,
            CheckpointSource::Servo,
            1_798_500_000_004,
            26_738_710,
            "c0584766696d",
            "servo",
        )
        .with_seq(88)
        .with_maker_slot("slot0");
        cp4.canonical_pools = Some(vec![
            "0x1111111111111111111111111111111111111111".to_string(),
            "0x2222222222222222222222222222222222222222".to_string(),
        ]);
        cp4.amount_in_wei = Some("1000000000000000000".to_string());
        cp4.sim_gross_wei = Some("250000000000000".to_string());
        cp4.sim_gas_used = Some(294_763);
        cp4.sim_base_gas_wei = Some("45000000000000".to_string());
        cp4.sim_coinbase_bid_wei = Some("185000000000000".to_string());
        cp4.winner_kind = Some("packed_0x16".to_string());
        cp4.packed_cycles = Some(2);
        cp4.packed_makers = Some(vec!["Goliath".to_string(), "Metric".to_string()]);
        cp4.chunk_count = Some(6);
        cp4.scale_down_bps = Some(3500);
        cp4.calldata_hex = Some("0x1234567890abcdef".to_string());
        cp4.fail_or_revert_reason = None;

        let mut cp5 = CheckpointRecordV1::cp5_submit_receipt(
            CheckpointRunMode::Live,
            CheckpointSource::MevBlocker,
            1_798_500_000_005,
            26_738_710,
            "c0584766696d",
            "mev-blocker",
        )
        .with_seq(99)
        .with_maker_slot("slot0")
        .with_slot_offset_ms(203);
        cp5.submitted = Some(true);
        cp5.channel = Some("builder-bundle".to_string());
        cp5.target_builders = Some(vec!["titan".to_string(), "beaverbuild".to_string()]);
        cp5.nonce = Some(417);
        cp5.replacement_uuid = Some("state-stream:titan-eu:26738710".to_string());
        cp5.replacement_seq = Some(3);
        cp5.overwritten_by = Some("state-stream:titan-eu:slot1:26738710".to_string());
        cp5.http_status = Some(200);
        cp5.builder_accepted = Some(true);
        cp5.builder_error = None;

        for (rec, expected_cp) in [
            (&cp1, "CP-1"),
            (&cp2, "CP-2"),
            (&cp3, "CP-3"),
            (&cp4, "CP-4"),
            (&cp5, "CP-5"),
        ] {
            let json = serde_json::to_string(rec).expect("serialize CheckpointRecordV1");
            let val: serde_json::Value =
                serde_json::from_str(&json).expect("parse CheckpointRecordV1 as JSON Value");
            assert_eq!(val["schema_version"], CHECKPOINT_AUDIT_SCHEMA_VERSION);
            assert_eq!(val["checkpoint"], expected_cp);
            let back: CheckpointRecordV1 =
                serde_json::from_str(&json).expect("deserialize CheckpointRecordV1");
            assert_eq!(&back, rec);
        }

        // Verify compact JSONL: absent Option fields MUST be omitted via skip_serializing_if.
        let minimal = CheckpointRecordV1::new(
            CheckpointKind::Cp1Ingress,
            CheckpointRunMode::DryRun,
            CheckpointSource::Claim,
            1_798_500_000_010,
            26_738_711,
            "c0584766696d",
            "claim",
        );
        let min_json = serde_json::to_string(&minimal).expect("serialize minimal record");
        assert!(min_json.contains("\"schema_version\":\"cp-audit-v1\""));
        assert!(min_json.contains("\"checkpoint\":\"CP-1\""));
        assert!(min_json.contains("\"mode\":\"dryrun\""));
        assert!(min_json.contains("\"source\":\"claim\""));
        assert!(!min_json.contains("victim_tx_hash"));
        assert!(!min_json.contains("sim_coinbase_bid_wei"));
        assert!(!min_json.contains("builder_accepted"));
        assert!(!min_json.contains("all_rev_seats"));
        assert!(!min_json.contains("chunk_count"));
        assert!(!min_json.contains("scale_down_bps"));
        assert!(!min_json.contains("calldata_hex"));

        // Verify BlockScan roundtrip as well so all 7 sources are exercised inside CheckpointRecordV1.
        let block_scan = CheckpointRecordV1::cp4_settle_bid(
            CheckpointRunMode::DryRun,
            CheckpointSource::BlockScan,
            1_798_500_000_011,
            26_738_712,
            "c0584766696d",
            "block-scan",
        );
        let bs_json = serde_json::to_string(&block_scan).expect("serialize block-scan record");
        let bs_back: CheckpointRecordV1 =
            serde_json::from_str(&bs_json).expect("deserialize block-scan record");
        assert_eq!(bs_back, block_scan);
        assert_eq!(bs_back.source, CheckpointSource::BlockScan);
    }
}
