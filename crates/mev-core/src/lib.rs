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
pub mod searcher_core;
pub mod settlement;
pub mod sizing;
pub mod state_stream_journal;
pub mod telemetry;
pub mod touch;

pub use evaluator::{
    ClaimOpportunityProvider, FrameR2QuoteBundle, FrameR2QuoteProvider, PreSizingStateSeeder,
    UnifiedEvaluatorConfig, UnifiedEvaluatorMetrics, UnifiedOpportunityEvaluator,
};
pub use searcher_core::{
    BlockHeadPricer, HeadPricingRequest, HeadPricingResult, L0EngineBlockPricer, SearcherCore,
    SearcherRunSummary, ZeroCopyOverlayCarryPricer,
};
pub use telemetry::{FlightRecorderSqlite, UnifiedTelemetrySink, FLIGHT_RECORDER_SQLITE_SCHEMA};
