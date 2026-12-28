//! Shared `RecordedEvaluationFacts` types defined in `mev-contracts` and re-exported by
//! `mev-core::state_stream_journal::core` so `mev-core` and `mev-streams` remain acyclic.

#![forbid(unsafe_code)]

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecordedR2QuoteSource {
    Probed,
    Cached,
    Failed,
    Deferred,
    Capped,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordedR2QuoteFact {
    pub edge_id: String,
    pub source: RecordedR2QuoteSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub amount_in: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub amount_out: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub witnessed_slot_count: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unwitnessed_account_read: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecordedEnumTableRole {
    Active,
    Passive,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecordedEnumTableStatus {
    Admitted,
    DroppedDisabled,
    DroppedNoSlot,
    DroppedUnvalued,
    DroppedConflictActive,
    DroppedZeroQuote,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordedEnumTableEdgeFact {
    pub edge_id: String,
    pub role: RecordedEnumTableRole,
    pub status: RecordedEnumTableStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub improved: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordedEnumCandidateFact {
    pub edge_ids: Vec<String>,
    pub hops: u64,
    pub in_bucket_rank: u64,
    pub merged_rank: u64,
    pub spread_bps: f64,
    pub selected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filter_reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecordedAmountExecutionStatus {
    Ok,
    Revert,
    NotRun,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecordedAmountPhase {
    Coarse,
    Fine,
    Whale,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordedCycleAmountFact {
    pub amount_in_raw: String,
    pub status: RecordedAmountExecutionStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gross_profit_weth: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gross_profit_negative: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gas_used: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub est_net_wei: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<RecordedAmountPhase>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecordedCycleMode {
    Parametric,
    NonParametricFallback,
    DirectBatch,
    NotRun,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordedCycleExecutionFact {
    pub cycle_index: u64,
    pub route_id: String,
    pub edge_ids: Vec<String>,
    pub flash_token: String,
    pub profit_token: String,
    pub mode: RecordedCycleMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub funding_group_count: Option<u64>,
    pub amounts: Vec<RecordedCycleAmountFact>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordedCompilationMetrics {
    pub actual_compiles: u64,
    pub template_reuses: u64,
    pub batch_fallbacks: u64,
    pub per_cycle_fallbacks: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordedSelfHealFacts {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub triggered_edges: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub missing_probe_edges: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub force_refresh_count: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub epoch: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordedEvaluationFacts {
    pub r2_quotes: Vec<RecordedR2QuoteFact>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enum_table: Option<Vec<RecordedEnumTableEdgeFact>>,
    pub enum_candidates: Vec<RecordedEnumCandidateFact>,
    pub cycle_executions: Vec<RecordedCycleExecutionFact>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compilation: Option<RecordedCompilationMetrics>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub self_heal: Option<RecordedSelfHealFacts>,
}

impl RecordedEvaluationFacts {
    /// `P0-D2`: Merges dynamic RFQ cycle executions directly into the SAME
    /// `frame_lifecycle.recordingFacts.cycleExecutions` list.
    pub fn merge_dynamic_rfq_executions(&mut self, rfq_cycles: Vec<RecordedCycleExecutionFact>) {
        for (next_idx, mut cyc) in (self.cycle_executions.len() as u64..).zip(rfq_cycles) {
            for amt in &mut cyc.amounts {
                if matches!(
                    amt.status,
                    RecordedAmountExecutionStatus::NotRun | RecordedAmountExecutionStatus::Unknown
                ) {
                    amt.gross_profit_weth = None;
                    amt.gross_profit_negative = None;
                    amt.gas_used = None;
                    amt.est_net_wei = None;
                }
            }
            cyc.cycle_index = next_idx;
            self.cycle_executions.push(cyc);
        }
    }
}
