//! R-29: Tiered `HOT_POOL` admission control preventing best-effort public mempool
//! simulations from starving high-priority State-Stream / MEV-Share / SERVO frames.

#![forbid(unsafe_code)]

use serde::{Deserialize, Serialize};

/// Execution priority tier on the unified process-wide `shared_hot_pool()`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HotPoolTier {
    /// State-Stream, MEV-Share, and SERVO: highest priority, never rejected by best-effort caps.
    HighPriority,
    /// Public Mempool R1 and other best-effort streams: bounded concurrency permit with
    /// non-blocking high-watermark drop so high-priority streams never queue behind mempool bursts.
    BestEffortMempool,
}

/// Non-`Option` admission parameters for `HotPoolDispatcher` (R-29).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotPoolAdmissionConfig {
    /// Maximum concurrent `BestEffortMempool` tasks allowed in flight on `shared_hot_pool()`.
    pub best_effort_max_in_flight: usize,
    /// When true, `BestEffortMempool` try-acquire immediately drops whenever any
    /// `HighPriority` frame is active on `shared_hot_pool()`.
    pub drop_best_effort_when_high_priority_active: bool,
}

impl HotPoolAdmissionConfig {
    /// Canonical production budget for a given `hot_pool_threads` count.
    pub fn for_hot_pool_threads(hot_pool_threads: usize) -> Self {
        Self {
            best_effort_max_in_flight: (hot_pool_threads / 2).max(1),
            drop_best_effort_when_high_priority_active: true,
        }
    }
}

/// Immediate non-blocking rejection reason for `BestEffortMempool` tasks under R-29.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HotPoolRejected {
    /// A `HighPriority` frame (State-Stream / MEV-Share / SERVO) is currently executing.
    HighPriorityActive,
    /// All `BestEffortMempool` semaphore permits are currently occupied (high-watermark drop).
    BestEffortSaturated,
}
