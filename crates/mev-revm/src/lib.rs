//! Pure-Rust in-process MDBX REVM engine, execution facts, R2 receipt decoder,
//! unified `HOT_POOL` / `BULK_POOL` tiered dispatcher (R-29), and MDBX RO thread-slot guard.

pub mod compute_pool;
pub mod exec_facts;
pub mod r2_receipt_decode;
pub mod revm_core;
pub mod revm_types;
pub mod sqlite_fixture;
pub mod state_db;
pub mod victim_tx;

pub use compute_pool::*;
pub use mev_contracts::{HotPoolAdmissionConfig, HotPoolRejected, HotPoolTier};
pub use revm_core::{
    bulk_pool_threads, dispatch_on_hot_pool, hot_pool_threads, is_hot_in_flight, shared_bulk_pool,
    shared_hot_pool, shared_hot_pool_dispatcher, try_acquire_hot_pool_permit,
    yield_if_hot_in_flight, HotInFlightGuard, HotPoolDispatcher, HotPoolPermit, R3aFrameSession,
    RevmCoreInner, BULK_POOL_THREADS, HOT_POOL_THREADS,
};
pub use revm_types::{
    WireEthBalanceSnapshot, WireFinalTxVerifyResp, WireVictimCallInput, WireVictimSimKind,
    WireVictimTxLog, WireVictimTxSimOutcome, WireVictimTxSimReq,
};
pub use sqlite_fixture::{OfflineSqliteStateFixture, SqliteFixtureAccount, SqliteFixtureError};
pub use state_db::{
    assert_mdbx_ro_thread_allowed, bytecode_has_env_sensitive_opcode,
    global_immutable_bytecode_cache, BlockReadCache, ImmutableBytecodeCache, MdbxOpenMode,
    MdbxThreadPolicy, StateDb, StateDbConfig, StateDbError, StrictSeededStateDbView,
};
