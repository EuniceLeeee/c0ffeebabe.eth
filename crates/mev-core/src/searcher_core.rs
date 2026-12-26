//! Unified `SearcherCore` harness wired identically across `live | replay | accept` entrypoints
//! via frozen `mev-contracts` traits (`BlockFeed`, `OrderflowFeed`, `WaveSink`, `TelemetryAndJournal`,
//! `RuntimeClock`, `BlockSnapshotStore`).

#![forbid(unsafe_code)]

use std::sync::Arc;

use mev_contracts::{
    BlockEvent, BlockFeed, BlockSnapshotStore, EntryMode, LiveSafetyConfig, OrderflowFeed,
    RuntimeClock, ShutdownPhase, TelemetryAndJournal, WaveSink,
};

/// Summary returned by a bounded `SearcherCore` harness run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearcherRunSummary {
    pub entry_mode: EntryMode,
    pub block_events_processed: u64,
    pub orderflow_events_processed: u64,
    pub final_execution_epoch: u64,
    pub shutdown_phases: Vec<ShutdownPhase>,
}

/// Core pure-Rust searcher runtime parameterized strictly by `mev-contracts` traits.
pub struct SearcherCore {
    pub entry_mode: EntryMode,
    pub safety_config: LiveSafetyConfig,
    pub clock: Arc<dyn RuntimeClock>,
    pub snapshots: Arc<BlockSnapshotStore>,
    pub block_feed: Box<dyn BlockFeed>,
    pub orderflow_feed: Box<dyn OrderflowFeed>,
    pub wave_sink: Arc<dyn WaveSink>,
    pub telemetry: Arc<dyn TelemetryAndJournal>,
}

impl SearcherCore {
    /// Drives the Live-First event loop until finite feed completion or explicit shutdown,
    /// executing the exact 5-step Stage 6.5.4 ordered shutdown sequence on exit.
    pub async fn run_until_complete(&mut self) -> Result<SearcherRunSummary, String> {
        self.safety_config
            .validate()
            .map_err(|e| format!("LiveSafetyConfig validation failed: {e}"))?;

        let mut block_events_processed = 0u64;
        let mut orderflow_events_processed = 0u64;

        loop {
            match self.block_feed.next_event(self.clock.as_ref()).await {
                Some(BlockEvent::NewHead {
                    execution_epoch, ..
                }) => {
                    let _ = self
                        .block_feed
                        .invalidate_context("new_head", self.clock.as_ref());
                    let _ = execution_epoch;
                    block_events_processed += 1;
                }
                Some(BlockEvent::Reorg { .. }) => {
                    let _ = self
                        .block_feed
                        .invalidate_context("reorg", self.clock.as_ref());
                    block_events_processed += 1;
                }
                Some(BlockEvent::PricingReady { snapshot, .. }) => {
                    self.snapshots.publish(snapshot);
                    block_events_processed += 1;
                }
                Some(BlockEvent::EndOfStream { .. }) | None => break,
            }
        }

        while let Some(_ev) = self.orderflow_feed.next_event(self.clock.as_ref()).await {
            orderflow_events_processed += 1;
        }

        self.orderflow_feed.stop_ingress();
        let shutdown_phases = self.telemetry.execute_ordered_shutdown(false)?;

        Ok(SearcherRunSummary {
            entry_mode: self.entry_mode,
            block_events_processed,
            orderflow_events_processed,
            final_execution_epoch: self.block_feed.current_execution_epoch(),
            shutdown_phases,
        })
    }
}
