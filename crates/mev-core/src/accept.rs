//! Wave R3 `accept` entrypoint core skeleton (`mev-core::accept`).
//!
//! Replaces TS `protocol-acceptance-test.ts` with pure-Rust full quoted-edge reading
//! (95,581+ edges), 177-family Rule 1–4 verification, and Reth recent-window witness support.

#![forbid(unsafe_code)]

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProtocolAcceptanceSummary {
    pub anchor_block: u64,
    pub total_families: usize,
    pub passed_families: usize,
    pub quoted_edge_count: usize,
    pub rule1_passed: usize,
    pub rule2_passed: usize,
    pub rule3_passed: usize,
    pub rule4_passed: usize,
}
