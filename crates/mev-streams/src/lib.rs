//! Pure-Rust Tokio WebSocket/TLS orderflow runtime, state-stream codec, and Live-First
//! `BlockFeed` / `OrderflowFeed` adapters (`mev-streams`).
//!
//! Transitional cross-bridge cold-compile callback has been physically removed.

pub mod block_feed;
pub mod orderflow;
pub mod state_stream_codec;
pub mod state_stream_contracts;
pub mod ws_stream;

pub use block_feed::{AcceptBlockFeed, LiveBlockFeed, ReplayBlockFeed};
pub use orderflow::UnifiedOrderflowFeed;
