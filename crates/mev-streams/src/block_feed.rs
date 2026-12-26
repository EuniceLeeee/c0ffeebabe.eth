//! Live-First `BlockFeed` implementations synchronized across all 3 entrypoints (`live | replay | accept`).
//!
//! - `LiveBlockFeed`: Beacon SSE + Reth `newHeads` race with immediate `execution_epoch` invalidation
//! - `ReplayBlockFeed`: 103-block disk header/delta replay implementing the exact same `BlockFeed` trait
//! - `AcceptBlockFeed`: single-anchor block feed for `mev-searcher accept`

#![forbid(unsafe_code)]

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};

use mev_contracts::{
    BlockEvent, BlockFeed, BlockFeedSource, BlockHeaderSummary, BoxFuture, RuntimeClock,
};

/// Live Beacon SSE + Reth `newHeads` race block feed skeleton (Wave R2).
pub struct LiveBlockFeed {
    pub beacon_sse_url: String,
    pub reth_ws_url: String,
    execution_epoch: AtomicU64,
    pending: VecDeque<BlockEvent>,
}

impl LiveBlockFeed {
    pub fn new(beacon_sse_url: impl Into<String>, reth_ws_url: impl Into<String>) -> Self {
        Self {
            beacon_sse_url: beacon_sse_url.into(),
            reth_ws_url: reth_ws_url.into(),
            execution_epoch: AtomicU64::new(0),
            pending: VecDeque::new(),
        }
    }

    pub fn push_event(&mut self, event: BlockEvent) {
        self.pending.push_back(event);
    }

    /// Builds the pure-Rust rustls+ring HTTP/SSE client for Beacon head events (Stage 6.5.2).
    pub fn build_beacon_sse_client() -> Result<reqwest::Client, String> {
        reqwest::Client::builder()
            .use_rustls_tls()
            .build()
            .map_err(|e| format!("failed to construct Beacon SSE rustls client: {e}"))
    }
}

impl BlockFeed for LiveBlockFeed {
    fn source_kind(&self) -> BlockFeedSource {
        BlockFeedSource::BeaconSse
    }

    fn current_execution_epoch(&self) -> u64 {
        self.execution_epoch.load(Ordering::Acquire)
    }

    fn invalidate_context(&self, _reason: &str, _clock: &dyn RuntimeClock) -> u64 {
        self.execution_epoch.fetch_add(1, Ordering::AcqRel) + 1
    }

    fn next_event<'a>(&'a mut self, _clock: &'a dyn RuntimeClock) -> BoxFuture<'a, Option<BlockEvent>> {
        let next = self.pending.pop_front();
        Box::pin(async move { next })
    }
}

/// Offline disk block feed for `mev-searcher replay` implementing the exact `BlockFeed` trait.
pub struct ReplayBlockFeed {
    execution_epoch: AtomicU64,
    headers: VecDeque<BlockHeaderSummary>,
    finished: bool,
}

impl ReplayBlockFeed {
    pub fn from_headers(headers: Vec<BlockHeaderSummary>) -> Self {
        Self {
            execution_epoch: AtomicU64::new(0),
            headers: headers.into(),
            finished: false,
        }
    }
}

impl BlockFeed for ReplayBlockFeed {
    fn source_kind(&self) -> BlockFeedSource {
        BlockFeedSource::ReplayDisk
    }

    fn current_execution_epoch(&self) -> u64 {
        self.execution_epoch.load(Ordering::Acquire)
    }

    fn invalidate_context(&self, _reason: &str, _clock: &dyn RuntimeClock) -> u64 {
        self.execution_epoch.fetch_add(1, Ordering::AcqRel) + 1
    }

    fn next_event<'a>(&'a mut self, clock: &'a dyn RuntimeClock) -> BoxFuture<'a, Option<BlockEvent>> {
        let ev = if let Some(header) = self.headers.pop_front() {
            let epoch = self.execution_epoch.fetch_add(1, Ordering::AcqRel) + 1;
            Some(BlockEvent::NewHead {
                header,
                source: BlockFeedSource::ReplayDisk,
                execution_epoch: epoch,
                received_at_ms: clock.now_unix_ms(),
            })
        } else if !self.finished {
            self.finished = true;
            Some(BlockEvent::EndOfStream {
                reason: "replay_blocks_exhausted".into(),
            })
        } else {
            None
        };
        Box::pin(async move { ev })
    }
}

/// Anchor-block feed for `mev-searcher accept` implementing the exact `BlockFeed` trait.
pub struct AcceptBlockFeed {
    execution_epoch: AtomicU64,
    anchor: Option<BlockHeaderSummary>,
    finished: bool,
}

impl AcceptBlockFeed {
    pub fn new(anchor: BlockHeaderSummary) -> Self {
        Self {
            execution_epoch: AtomicU64::new(0),
            anchor: Some(anchor),
            finished: false,
        }
    }
}

impl BlockFeed for AcceptBlockFeed {
    fn source_kind(&self) -> BlockFeedSource {
        BlockFeedSource::AcceptAnchor
    }

    fn current_execution_epoch(&self) -> u64 {
        self.execution_epoch.load(Ordering::Acquire)
    }

    fn invalidate_context(&self, _reason: &str, _clock: &dyn RuntimeClock) -> u64 {
        self.execution_epoch.fetch_add(1, Ordering::AcqRel) + 1
    }

    fn next_event<'a>(&'a mut self, clock: &'a dyn RuntimeClock) -> BoxFuture<'a, Option<BlockEvent>> {
        let ev = if let Some(header) = self.anchor.take() {
            let epoch = self.execution_epoch.fetch_add(1, Ordering::AcqRel) + 1;
            Some(BlockEvent::NewHead {
                header,
                source: BlockFeedSource::AcceptAnchor,
                execution_epoch: epoch,
                received_at_ms: clock.now_unix_ms(),
            })
        } else if !self.finished {
            self.finished = true;
            Some(BlockEvent::EndOfStream {
                reason: "accept_anchor_completed".into(),
            })
        } else {
            None
        };
        Box::pin(async move { ev })
    }
}
