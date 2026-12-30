//! Pure-Rust searcher core crate (`mev-core`):
//! - Migrated Wave A–C shared bases: `state_stream_journal`, `flight_recorder`
//! - Wave R1–R4 unified core: `ready`, `touch`, `pricing`, `r2_overlay`, `accept`, `sizing`,
//!   `settlement`, `telemetry` (`rusqlite` `index.sqlite`), `evaluator`, and unified `searcher_core`.
//!
//! Hard invariants:
//! - ZERO `napi` dependencies
//! - ZERO raw `SystemTime::now()` calls (all time reads route via `mev_contracts::clock`)

pub mod accept;
pub mod evaluator;
pub mod flight_recorder;
pub mod pricing;
pub mod r2_overlay;
pub mod ready;
pub mod scheduler;
pub mod searcher_core;
pub mod settlement;
pub mod sizing;
pub mod state_stream_journal;
pub mod telemetry;
pub mod touch;

pub use evaluator::{
    ClaimOpportunityProvider, EvaluatorStageTimingRecord, FrameR2QuoteBundle,
    FrameR2QuoteProvider, ReplayDiscipline, UnifiedEvaluatorConfig, UnifiedEvaluatorMetrics,
    UnifiedOpportunityEvaluator,
};
pub use pricing::{
    LoopbackRethHistoricalStateReader, DEFAULT_HISTORICAL_RPC_TIMEOUT,
    DEFAULT_LOOPBACK_RETH_RPC_URL,
};
pub use searcher_core::{
    BlockHeadPricer, CutoverSegmentTimings, HeadPricingRequest, HeadPricingResult,
    L0EngineBlockPricer, SearcherCore, SearcherRunOptions, SearcherRunSummary,
    ZeroCopyOverlayCarryPricer,
};
pub use telemetry::{FlightRecorderSqlite, UnifiedTelemetrySink, FLIGHT_RECORDER_SQLITE_SCHEMA};

/// Crate-wide test serializer for unit tests that acquire permits from or inspect the
/// process-global `mev_revm::shared_hot_pool_dispatcher()` / `HOT_IN_FLIGHT` counter.
/// Uses `tokio::sync::Mutex` so sync `#[test]` functions call `.blocking_lock()` and async
/// `#[tokio::test]` functions call `.lock().await` cleanly without `await_holding_lock`.
#[cfg(test)]
pub(crate) static HOT_POOL_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
