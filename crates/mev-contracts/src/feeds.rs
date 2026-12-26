//! Live-First I/O boundary traits: `BlockFeed` & `OrderflowFeed`.
//!
//! Modeled strictly on `live` async concurrency, preemption, Beacon SSE + `newHeads` race,
//! execution-epoch invalidation, and 6-stream priority/backpressure semantics.
//! `replay` and `accept` implement these EXACT same traits using disk/anchor fixtures.

#![forbid(unsafe_code)]

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use alloy_primitives::{Address, B256, Bytes, U256};
use serde::{Deserialize, Serialize};

use crate::clock::RuntimeClock;
use crate::hot_pool::HotPoolTier;
use crate::snapshot::BlockSnapshot;
use crate::stream_snapshot::{CanonicalStateDiff, StreamFrameSnapshot};
use crate::wave_sink::WaveChannelKind;

/// Origin of a `BlockEvent` (live Beacon SSE vs Reth `newHeads` race, or offline disk/anchor).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BlockFeedSource {
    BeaconSse,
    RethNewHeads,
    ReplayDisk,
    AcceptAnchor,
}

/// Canonical Ethereum block header metadata emitted on head arrival or reorg.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockHeaderSummary {
    pub number: u64,
    pub hash: B256,
    pub parent_hash: B256,
    pub timestamp_sec: u64,
    pub base_fee_per_gas_wei: u128,
    pub gas_limit: u64,
    pub gas_used: u64,
    pub slot: Option<u64>,
}

/// Atomic block lifecycle event emitted by [`BlockFeed`].
#[derive(Debug, Clone, PartialEq)]
pub enum BlockEvent {
    /// New canonical head observed (via Beacon SSE or Reth `newHeads` race); triggers immediate
    /// invalidation of the prior execution epoch before L0 incremental pricing runs.
    NewHead {
        header: BlockHeaderSummary,
        source: BlockFeedSource,
        execution_epoch: u64,
        received_at_ms: u64,
    },
    /// Same-height or shallow chain reorganization replacing `old_head_hash` with `new_head`.
    Reorg {
        old_head_hash: B256,
        new_head: BlockHeaderSummary,
        source: BlockFeedSource,
        execution_epoch: u64,
        received_at_ms: u64,
    },
    /// L0 incremental pricing completed and atomic `ArcSwap<BlockSnapshot>` is ready to publish.
    PricingReady {
        snapshot: Arc<BlockSnapshot>,
        execution_epoch: u64,
        observer_wall_ms: f64,
        endpoint_prewarm_ms: f64,
    },
    /// Clean termination of a finite feed (`replay` or `accept`, or graceful live shutdown).
    EndOfStream { reason: String },
}

/// Boxed future helper for dyn-compatible async feed traits without external `async-trait` proc-macro.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Live-First canonical block feed boundary (Beacon SSE + `newHeads` race / Replay disk / Accept anchor).
pub trait BlockFeed: Send + Sync {
    /// Identifies the concrete source kind of this feed.
    fn source_kind(&self) -> BlockFeedSource;

    /// Returns the monotonically increasing `execution_epoch` invalidated on every head/reorg.
    fn current_execution_epoch(&self) -> u64;

    /// Immediately invalidates the current execution context on head/reorg race and returns the new epoch.
    fn invalidate_context(&self, reason: &str, clock: &dyn RuntimeClock) -> u64;

    /// Yields the next atomic [`BlockEvent`], or `None` once the feed has shut down.
    fn next_event<'a>(&'a mut self, clock: &'a dyn RuntimeClock) -> BoxFuture<'a, Option<BlockEvent>>;
}

/// All 6 production orderflow streams supported by `SearcherCore`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OrderflowStreamKind {
    StateStream,
    PublicMempool,
    MevBlocker,
    Servo,
    MevShare,
    Claim,
}

impl OrderflowStreamKind {
    /// Enforces R-29 tiered admission policy:
    /// - `StateStream`, `MevShare`, `Servo` -> [`HotPoolTier::HighPriority`]
    /// - `PublicMempool`, `MevBlocker`, `Claim` -> [`HotPoolTier::BestEffortMempool`]
    pub const fn hot_pool_tier(self) -> HotPoolTier {
        match self {
            Self::StateStream | Self::MevShare | Self::Servo => HotPoolTier::HighPriority,
            Self::PublicMempool | Self::MevBlocker | Self::Claim => HotPoolTier::BestEffortMempool,
        }
    }
}

/// Backpressure / admission outcome reported by [`OrderflowFeed`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OrderflowBackpressure {
    Accepted,
    CoalescedLatestWins,
    DroppedHighWatermark,
    Cancelled,
}

/// Structured unsigned RPC call payload emitted when signed EIP-2718 `raw` / `rawTx`
/// bytes are unavailable (`P0-07`).
///
/// Strictly separated from [`OrderflowPayload::PublicMempool`] (`raw_tx`) so plain RPC
/// calldata (`input`/`data`) is NEVER fed into an EIP-2718 signed-transaction decoder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimulatedCallPayload {
    pub tx_hash: B256,
    pub from: Address,
    pub to: Option<Address>,
    pub data: Bytes,
    pub value: U256,
    pub gas_limit: u64,
    pub max_fee_per_gas_wei: u128,
    pub nonce: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_block: Option<u64>,
}

/// Strictly discriminated Public Mempool transaction representation (`P0-07`).
///
/// - [`PublicMempoolTxPayload::RawTx`] holds ONLY real signed RLP `raw`/`rawTx` bytes.
/// - [`PublicMempoolTxPayload::SimulatedCall`] holds an unsigned RPC transaction object.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PublicMempoolTxPayload {
    RawTx {
        tx_hash: B256,
        from: Address,
        to: Option<Address>,
        raw_tx: Bytes,
    },
    SimulatedCall(SimulatedCallPayload),
}

impl PublicMempoolTxPayload {
    #[inline]
    pub const fn tx_hash(&self) -> B256 {
        match self {
            Self::RawTx { tx_hash, .. } => *tx_hash,
            Self::SimulatedCall(c) => c.tx_hash,
        }
    }

    #[inline]
    pub const fn from_address(&self) -> Address {
        match self {
            Self::RawTx { from, .. } => *from,
            Self::SimulatedCall(c) => c.from,
        }
    }

    #[inline]
    pub const fn to_address(&self) -> Option<Address> {
        match self {
            Self::RawTx { to, .. } => *to,
            Self::SimulatedCall(c) => c.to,
        }
    }

    #[inline]
    pub fn is_signed_raw_tx(&self) -> bool {
        matches!(self, Self::RawTx { raw_tx, .. } if !raw_tx.is_empty())
    }

    /// Converts ONLY real signed non-empty RLP `RawTx` into [`OrderflowPayload::PublicMempool`].
    /// Returns `None` for [`PublicMempoolTxPayload::SimulatedCall`] or empty `raw_tx`.
    pub fn into_signed_orderflow_payload(self) -> Option<OrderflowPayload> {
        match self {
            Self::RawTx {
                tx_hash,
                from,
                to,
                raw_tx,
            } if !raw_tx.is_empty() => Some(OrderflowPayload::PublicMempool {
                tx_hash,
                from,
                to,
                raw_tx,
            }),
            _ => None,
        }
    }

    /// Converts either signed non-empty `RawTx` into [`OrderflowPayload::PublicMempool`] OR
    /// unsigned RPC tx metadata into [`OrderflowPayload::SimulatedCall`] (`P0-07`).
    pub fn into_orderflow_payload(self) -> Option<OrderflowPayload> {
        match self {
            Self::RawTx {
                tx_hash,
                from,
                to,
                raw_tx,
            } if !raw_tx.is_empty() => Some(OrderflowPayload::PublicMempool {
                tx_hash,
                from,
                to,
                raw_tx,
            }),
            Self::SimulatedCall(call) => Some(OrderflowPayload::SimulatedCall(call)),
            _ => None,
        }
    }
}

/// Typed payload across all 6 orderflow streams.
#[derive(Debug, Clone, PartialEq)]
pub enum OrderflowPayload {
    StateStream(Box<StreamFrameSnapshot>),
    PublicMempool {
        tx_hash: B256,
        from: Address,
        to: Option<Address>,
        raw_tx: Bytes,
    },
    /// Unsigned RPC pending transaction / call-input payload (`P0-07`), strictly separated from
    /// signed RLP [`OrderflowPayload::PublicMempool`] (`raw_tx`).
    SimulatedCall(SimulatedCallPayload),
    MevBlocker {
        tx_hash: B256,
        hint_json: String,
    },
    Servo {
        order_id: String,
        target_block: u64,
        raw_payload: String,
    },
    MevShare {
        hint_hash: B256,
        logs_json: String,
    },
    Claim {
        claim_id: String,
        target_contract: Address,
        target_block: u64,
    },
}

/// Single orderflow event stamped with `received_at_ms` from [`RuntimeClock`] and carrying
/// a live preemption `cancel_token`.
#[derive(Debug, Clone)]
pub struct OrderflowEvent {
    pub stream_kind: OrderflowStreamKind,
    pub stream_name: String,
    pub tier: HotPoolTier,
    pub connection_epoch: u64,
    pub seq: u64,
    pub target_block: Option<u64>,
    /// Always sourced from injected `RuntimeClock::now_unix_ms()`.
    pub received_at_ms: u64,
    pub payload: OrderflowPayload,
    /// Set to `true` on Latest-Wins preemption or block cutover so `HOT_POOL` aborts in `< 1 ms` (R-21).
    pub cancel_token: Arc<AtomicBool>,
}

/// Live-First async orderflow stream boundary covering all 6 streams with priority tiering,
/// cancellation, and backpressure.
pub trait OrderflowFeed: Send + Sync {
    /// Streams currently subscribed by this feed.
    fn subscribed_streams(&self) -> Vec<OrderflowStreamKind>;

    /// Yields the next [`OrderflowEvent`] (stamped using `clock`), or `None` at stream termination.
    fn next_event<'a>(&'a mut self, clock: &'a dyn RuntimeClock) -> BoxFuture<'a, Option<OrderflowEvent>>;

    /// Signals graceful stop of all ingress connections (Step 1 of Stage 6.5.4 shutdown).
    fn stop_ingress(&self);
}

/// Canonical origin of an opportunity evaluation task (`D2`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OpportunitySource {
    BlockScan,
    StateStream,
    PublicMempool,
    MevBlocker,
    Servo,
    MevShare,
    Claim,
}

impl From<OrderflowStreamKind> for OpportunitySource {
    fn from(kind: OrderflowStreamKind) -> Self {
        match kind {
            OrderflowStreamKind::StateStream => Self::StateStream,
            OrderflowStreamKind::PublicMempool => Self::PublicMempool,
            OrderflowStreamKind::MevBlocker => Self::MevBlocker,
            OrderflowStreamKind::Servo => Self::Servo,
            OrderflowStreamKind::MevShare => Self::MevShare,
            OrderflowStreamKind::Claim => Self::Claim,
        }
    }
}

impl OpportunitySource {
    /// Enforces R-29 tiered admission policy across block-scan and orderflow sources:
    /// - `BlockScan`, `StateStream`, `MevShare`, `Servo` -> [`HotPoolTier::HighPriority`]
    /// - `PublicMempool`, `MevBlocker`, `Claim` -> [`HotPoolTier::BestEffortMempool`]
    pub const fn hot_pool_tier(self) -> HotPoolTier {
        match self {
            Self::BlockScan | Self::StateStream | Self::MevShare | Self::Servo => {
                HotPoolTier::HighPriority
            }
            Self::PublicMempool | Self::MevBlocker | Self::Claim => {
                HotPoolTier::BestEffortMempool
            }
        }
    }
}

/// Unified opportunity evaluation task feeding the single hot-path pipeline (`D2`).
#[derive(Debug, Clone)]
pub struct OpportunityTask {
    pub task_id: u64,
    pub source: OpportunitySource,
    pub stream_name: String,
    pub tier: HotPoolTier,
    pub block_snapshot: Arc<BlockSnapshot>,
    pub state_diff_overlay: Option<CanonicalStateDiff>,
    pub r2_targets: Vec<String>,
    pub seed_edge_ids: Vec<String>,
    pub victim_context: Option<OrderflowPayload>,
    pub channel_hint: Option<WaveChannelKind>,
    pub target_block: Option<u64>,
    pub received_at_ms: u64,
    pub cancel_token: Arc<AtomicBool>,
}
