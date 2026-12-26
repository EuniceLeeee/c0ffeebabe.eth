//! Shared execution-fact enums (`FeeRecipientSpec`, `ProbeProtocol`) defined in `mev-contracts`
//! and re-exported by `mev-revm::exec_facts` to keep the 9-crate workspace DAG strictly acyclic.

#![forbid(unsafe_code)]

use alloy_primitives::Address;
use serde::{Deserialize, Serialize};

/// 3-state `feeRecipient` semantics (`P0-A7`, `P0-C2`).
///
/// Strictly separates:
/// - `DefaultCoinbase` (omitted / `undefined`)
/// - `Disabled` (explicit `null` / `"none"`)
/// - `Address(addr)` (explicit 20-byte coinbase address)
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(tag = "kind", content = "address", rename_all = "snake_case")]
pub enum FeeRecipientSpec {
    DefaultCoinbase,
    Disabled,
    Address(Address),
}

/// Probe wire protocol dispatched strictly by enum (zero 32-byte raw `uint256` fallback, `P0-C6`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProbeProtocol {
    /// `StartupPrefixBatchProbe` single-item envelope (`0xba7c0001`, `processed == 1`).
    StartupPrefixBatchProbe,
    /// `NodeProgramQuote` authenticated terminal-revert receipt (`mev.node-program-quote.receipt.v2`).
    NodeProgramQuote,
    /// Standalone `StartupPrefixProgram` emitting `StartupPrefixReceipt` logs / `RuntimeHopFailed` revert.
    StandaloneStartupPrefix,
}
