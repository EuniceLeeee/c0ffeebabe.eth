//! Wave R1 Ready topology loader & `l1FamilyFingerprint` binding skeleton (`mev-core::ready`).

#![forbid(unsafe_code)]

use std::sync::Arc;

use alloy_primitives::B256;
use mev_contracts::{StaticEdgeRecord, StaticTopology};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadyLoadConfig {
    pub chain_id: u64,
    pub l1_family_fingerprint: String,
    pub runtime_input_edge_sha256: B256,
}

pub fn build_static_topology(
    cfg: &ReadyLoadConfig,
    edges: Vec<StaticEdgeRecord>,
) -> Arc<StaticTopology> {
    StaticTopology::build(
        cfg.chain_id,
        cfg.l1_family_fingerprint.clone(),
        cfg.runtime_input_edge_sha256,
        edges,
    )
}
