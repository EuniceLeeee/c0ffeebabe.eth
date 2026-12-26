//! Shared state-stream snapshot & edge ownership types defined in `mev-contracts` and
//! re-exported by `mev-streams::state_stream_codec` so `mev-core` and `mev-streams` remain acyclic.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

pub const DEFAULT_BOMBORA_FEE_RECIPIENT: &str = "0x85c2e985a4fb5c3ff25ee27ee424abd851e4cb33";
pub const DEFAULT_TITAN_FEE_RECIPIENT: &str = "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97";

pub type CanonicalStateDiff = BTreeMap<String, BTreeMap<String, String>>;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamVenueSnapshot {
    pub venue_key: String,
    pub quote_address: Option<String>,
    pub maker: Option<String>,
    pub priced_addresses: Vec<String>,
    pub state_diff_addresses: Vec<String>,
    pub state_diff: CanonicalStateDiff,
    pub input_digest: String,
    pub updated_at_ms: f64,
    pub expires_at_ms: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamFrameSnapshot {
    pub stream_name: String,
    pub ws_url: String,
    pub connection_epoch: u64,
    pub seq: u64,
    pub target_block: Option<u64>,
    pub target_slot: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fee_recipient: Option<String>,
    pub has_trusted_metadata: bool,
    pub received_at_ms: f64,
    pub earliest_expires_at_ms: f64,
    pub active_venue_count: usize,
    pub venues: Vec<StreamVenueSnapshot>,
    pub priced_addresses: Vec<String>,
    pub state_diff_addresses: Vec<String>,
    pub withdrawn_addresses: Vec<String>,
    pub conflicting_addresses: Vec<String>,
    pub merged_state_diff: CanonicalStateDiff,
    pub state_diff_digest: String,
    pub slot_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub venue_input_digests: Option<Vec<(String, String)>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct StreamKeepaliveEvent {
    pub stream_name: String,
    pub connection_epoch: u64,
    pub target_block: Option<u64>,
    pub target_slot: Option<u64>,
    pub received_at_ms: f64,
    pub earliest_expires_at_ms: f64,
    pub venue_expires_at_ms: Vec<(String, f64)>,
    pub state_diff_digest: Option<String>,
    pub venue_input_digests: Vec<(String, String)>,
}

/// Stateful per-block/epoch tracker implementing `P0-06` edge ownership & ever-priced suppression.
#[derive(Debug, Clone, Default)]
pub struct EdgeOwnershipTracker {
    ever_priced_edge_ids: BTreeSet<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameEdgeOwnership {
    pub venue_keys_by_edge: BTreeMap<String, BTreeSet<String>>,
    pub priced_edge_ids: BTreeSet<String>,
    pub diff_only_edge_ids: Vec<String>,
    /// Cumulative set of edges ever directly priced in the current block/epoch scope (`P0-06`).
    pub ever_priced_edge_ids: BTreeSet<String>,
    /// Previously directly-priced edges whose pool/resource is STILL mutated in
    /// `snapshot.state_diff_addresses` while absent from `priced_edge_ids` (`P0-06`).
    pub suppressed_ever_priced_diff_edge_ids: BTreeSet<String>,
}

impl EdgeOwnershipTracker {
    pub fn clear(&mut self) {
        self.ever_priced_edge_ids.clear();
    }

    pub fn assign_frame_owners<F>(
        &mut self,
        snapshot: &StreamFrameSnapshot,
        mut resolve_edges_for_addr: F,
    ) -> FrameEdgeOwnership
    where
        F: FnMut(&str) -> Vec<String>,
    {
        let mut priced_owners: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
        let mut diff_writers: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
        for v in &snapshot.venues {
            for addr in &v.priced_addresses {
                priced_owners
                    .entry(addr.as_str())
                    .or_default()
                    .insert(v.venue_key.as_str());
            }
            for addr in &v.state_diff_addresses {
                diff_writers
                    .entry(addr.as_str())
                    .or_default()
                    .insert(v.venue_key.as_str());
            }
        }
        let mut venue_keys_by_edge: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        let mut priced_edge_ids = BTreeSet::new();
        let mut active_set = BTreeSet::new();
        let mut diff_only_edge_ids = Vec::new();
        let mut suppressed_ever_priced_diff_edge_ids = BTreeSet::new();

        for p_addr in &snapshot.priced_addresses {
            for eid in resolve_edges_for_addr(p_addr) {
                priced_edge_ids.insert(eid.clone());
                active_set.insert(eid.clone());
                if let Some(owners) = priced_owners.get(p_addr.as_str()) {
                    let dst = venue_keys_by_edge.entry(eid).or_default();
                    for &vk in owners {
                        dst.insert(vk.to_string());
                    }
                }
            }
        }
        for d_addr in &snapshot.state_diff_addresses {
            for eid in resolve_edges_for_addr(d_addr) {
                if priced_edge_ids.contains(&eid) {
                    continue;
                }
                if self.ever_priced_edge_ids.contains(&eid) {
                    suppressed_ever_priced_diff_edge_ids.insert(eid);
                    continue;
                }
                if active_set.insert(eid.clone()) {
                    diff_only_edge_ids.push(eid.clone());
                }
                if let Some(writers) = diff_writers.get(d_addr.as_str()) {
                    let dst = venue_keys_by_edge.entry(eid).or_default();
                    for &vk in writers {
                        dst.insert(vk.to_string());
                    }
                }
            }
        }
        for eid in &priced_edge_ids {
            self.ever_priced_edge_ids.insert(eid.clone());
        }
        FrameEdgeOwnership {
            venue_keys_by_edge,
            priced_edge_ids,
            diff_only_edge_ids,
            ever_priced_edge_ids: self.ever_priced_edge_ids.clone(),
            suppressed_ever_priced_diff_edge_ids,
        }
    }
}

/// Pin ONLY the makers actually used by `winning_edge_ids` (`P0-A3`, never whole-frame union).
pub fn pin_venues_for_wave(
    winning_edge_ids: &[String],
    ownership: &FrameEdgeOwnership,
    snapshot: &StreamFrameSnapshot,
) -> (BTreeSet<String>, BTreeMap<String, String>) {
    let mut keys = BTreeSet::new();
    for eid in winning_edge_ids {
        if let Some(vks) = ownership.venue_keys_by_edge.get(eid) {
            for vk in vks {
                keys.insert(vk.clone());
            }
        }
    }
    let mut digests = BTreeMap::new();
    for v in &snapshot.venues {
        if keys.contains(&v.venue_key) {
            digests.insert(v.venue_key.clone(), v.input_digest.clone());
        }
    }
    (keys, digests)
}
