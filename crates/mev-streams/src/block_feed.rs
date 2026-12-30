//! Live-First `BlockFeed` implementations synchronized across all 3 entrypoints (`live | replay | accept`).
//!
//! - [`LiveBlockFeed`]: Concurrent Beacon SSE (`reqwest` + `rustls-tls`) + Reth WebSocket
//!   `newHeads` (`tokio-tungstenite` + `rustls`/`ring`) race with exact `(number, hash)` deduplication,
//!   immediate same-height & parent-hash-discontinuity reorg detection, RFC 6455 `Ping -> Pong`
//!   isolation from business head watchdog (R-16 / R-26), exponential backoff reconnect, and clean
//!   cancellation via shutdown token.
//! - [`ReplayBlockFeed`]: Offline `input-journal.zst` feeder resolving canonical header bodies
//!   from local Reth (or injected fetcher), with fail-closed parent-hash chain validation,
//!   synthetic reorg injection, and `ReplayTimingMode::{Sequential, EventOverlap, Wall1x}` pacing.
//! - [`AcceptBlockFeed`]: Single-anchor feeder for `mev-searcher accept`, loaded from Stage 0
//!   `package-a-sealed-acceptance/` metadata, standalone header JSON, or local loopback Reth RPC
//!   (`http://127.0.0.1:8545`, 0 Alchemy CU).

#![forbid(unsafe_code)]

pub mod accept;
pub mod dedup;
pub mod header_parse;
pub mod live;
pub mod replay;

pub use accept::AcceptBlockFeed;
pub use dedup::{CanonicalHeadTracker, HeadClassification, HeadIngestDecision, HeadTrackerMetrics};
pub use header_parse::{
    fetch_eth_header_by_hash, fetch_eth_header_by_number, is_loopback_url,
    parse_beacon_head_sse_event, parse_eth_header_value, parse_observed_header_details,
    scrub_endpoint_url, BeaconHeadSseEvent, BlockFeedError, ObservedHeaderDetails, RawSseEvent,
    SseFrameParser,
};
pub use live::{
    parse_new_heads_notification, LiveBlockFeed, LiveBlockFeedConfig, LiveBlockFeedMetrics,
    LiveBlockFeedShutdown,
};
pub use replay::{
    read_journal_head_arrivals, validate_parent_chain, JournalHeadArrival, ReplayBlockFeed,
    ReplayBlockFeedOptions, ReplayCommittedHeadGate, Wall1xFirstBlockReadyGate,
};
