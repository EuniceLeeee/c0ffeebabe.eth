//! Pure-Rust Tokio WebSocket/TLS orderflow runtime, state-stream codec, and Live-First
//! `BlockFeed` / `OrderflowFeed` adapters (`mev-streams`).
//!
//! Pure Tokio/rustls orderflow runtime without legacy hot-pipeline coupling or transitional
//! cross-bridge cold-compile callbacks.

#![forbid(unsafe_code)]

pub mod block_feed;
pub mod orderflow;
pub mod state_stream_codec;
pub mod state_stream_contracts;
pub mod ws_stream;

pub use block_feed::{
    AcceptBlockFeed, LiveBlockFeed, ReplayBlockFeed, ReplayCommittedHeadGate,
    Wall1xFirstBlockReadyGate,
};
pub use orderflow::{
    ClaimOrderflowFeed, MevBlockerOrderflowFeed, MevBlockerWsSendError, MevBlockerWsSender,
    MevShareOrderflowFeed, PublicMempoolOrderflowFeed, ReplayOrderflowFeed, ServoOrderflowFeed,
    StateStreamOrderflowFeed, UnifiedOrderflowFeed,
};
