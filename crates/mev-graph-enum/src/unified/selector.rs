//! Stage 4 Unified 28-Seat Selector (`UnifiedSeatSelector`) under `D1-F` (Capacity & Depth
//! Zero-Influence Invariant): pure-spread ranking, independent 4-hop bucket ranking, pure-spread
//! short-hop protection floors, reject-cache filtering, and post-dedup Seat #1 incumbent
//! preservation (ZERO single-sided/two-sided capacity or `depth_score` ranking!).
//!
//! `#![forbid(unsafe_code)]`; ZERO runtime `.unwrap()`/`.expect()`.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use alloy_primitives::{Address, U256};
use mev_contracts::recording_facts::RecordedEnumCandidateFact;
use num_bigint::BigUint;

use crate::closure::{
    canonical_cycle_route_key, default_pure_three_hop_floor, default_pure_two_hop_floor,
    select_r3a_seats_with_pure_hop_floors, R3aFilterReason, R3aSeatCandidateInput,
    R3aSeatSelectionConfig,
};
pub use crate::econ_rules::estimate_cycle_two_sided_capacity_weth;
use crate::econ_rules::{
    bucket_and_rank_enumerated_cycles, post_process_r3a_seats, prepare_r3a_seat_selection,
    EdgeTopologyIndex, EnumeratedCycleCandidate, FinalizedR3aSeats, R3aSeatPrepInput,
    RankedCycleCandidate, SeatFilterReason, TokenMarkRate,
};

use super::kernel::UnifiedEnumCycle;

/// Default maximum hops for unified enumeration (`P0-5`: always 6 hops by default).
pub const DEFAULT_UNIFIED_MAX_HOPS: usize = 6;
/// Default raw search cap before 4-bucket round-robin truncation (`P0-5`: 224 -> 112 -> 28).
pub const DEFAULT_UNIFIED_RAW_SEARCH_CAP: usize = 224;
/// Default distinct candidate scan cap before seat selection (`P0-5`: 112).
pub const DEFAULT_UNIFIED_SCAN_CAP: usize = 112;
/// Default maximum R3a seats selected per frame (`P0-5`: 28 seats).
pub const DEFAULT_UNIFIED_MAX_SEATS: usize = 28;

#[inline]
fn to_closure_filter_reason(r: SeatFilterReason) -> R3aFilterReason {
    match r {
        SeatFilterReason::ScanCap => R3aFilterReason::ScanCap,
        SeatFilterReason::DuplicatePoolSet => R3aFilterReason::DuplicatePoolSet,
        SeatFilterReason::RejectCachePool => R3aFilterReason::RejectCachePool,
        SeatFilterReason::RejectCacheOverlayWatermark => {
            R3aFilterReason::RejectCacheOverlayWatermark
        }
        SeatFilterReason::RejectCacheRoute => R3aFilterReason::RejectCacheRoute,
        SeatFilterReason::SeatCap => R3aFilterReason::SeatCap,
        SeatFilterReason::DeadlineExpired => R3aFilterReason::DeadlineExpired,
    }
}

#[inline]
fn from_closure_filter_reason(r: R3aFilterReason) -> SeatFilterReason {
    match r {
        R3aFilterReason::ScanCap => SeatFilterReason::ScanCap,
        R3aFilterReason::DuplicatePoolSet => SeatFilterReason::DuplicatePoolSet,
        R3aFilterReason::RejectCachePool => SeatFilterReason::RejectCachePool,
        R3aFilterReason::RejectCacheOverlayWatermark => {
            SeatFilterReason::RejectCacheOverlayWatermark
        }
        R3aFilterReason::RejectCacheRoute => SeatFilterReason::RejectCacheRoute,
        R3aFilterReason::SeatCap => SeatFilterReason::SeatCap,
        R3aFilterReason::DeadlineExpired => SeatFilterReason::DeadlineExpired,
    }
}

/// Request inputs to [`UnifiedSeatSelector::select`].
pub struct UnifiedSeatSelectionRequest<'a> {
    pub cycles: &'a [UnifiedEnumCycle],
    pub index: &'a EdgeTopologyIndex,
    pub active_quotes: &'a HashMap<String, (U256, U256)>,
    pub base_quotes: &'a HashMap<String, (U256, U256)>,
    pub token_marks: &'a BTreeMap<Address, TokenMarkRate>,
    pub extra_marks: &'a BTreeMap<Address, TokenMarkRate>,
    pub weth_address: Address,
    pub disabled_edge_ids: &'a BTreeSet<String>,
    pub rejected_pool_instance_keys: &'a HashSet<String>,
    pub touched_instance_keys: &'a HashSet<String>,
    pub incumbent_route_edge_ids: Option<&'a [String]>,
    pub max_cycles: usize,
    pub distinct_scan_cap: usize,
    pub multi_cycle_packing_enabled: bool,
    pub requested_fine_top_k: Option<usize>,
    /// Retired under `D1-F` (replaces `R-24`): retained solely for struct/source compatibility
    /// and unconditionally ignored — has **ZERO effect** on candidate filtering, tie-breaking,
    /// seat admission, or ordering.
    pub use_two_sided_capacity: bool,
}

/// Complete output of [`UnifiedSeatSelector::select`].
#[derive(Debug, Clone)]
pub struct UnifiedSeatSelectionResult {
    pub ranked_candidates: Vec<RankedCycleCandidate>,
    pub finalized: FinalizedR3aSeats,
    pub recorded_facts: Vec<RecordedEnumCandidateFact>,
    pub distinct_pool_count: usize,
    pub incumbent_explicitly_invalidated: bool,
}

impl UnifiedSeatSelectionResult {
    /// Returns true if a cycle matching `edge_ids` (up to cyclic rotation) was selected in the
    /// final seat list.
    pub fn contains_selected_route(&self, edge_ids: &[String]) -> bool {
        let target = canonical_cycle_route_key(edge_ids);
        self.finalized
            .selected_seats
            .iter()
            .any(|seat| canonical_cycle_route_key(&seat.edge_ids) == target)
    }
}

/// Unified 28-seat R3a candidate selector shared across State-Stream, BlockScan, and Backrun.
pub struct UnifiedSeatSelector;

impl UnifiedSeatSelector {
    /// Buckets enumerated cycles (independent 4-hop bucket), preserves/synthesizes Seat #1
    /// incumbents post-dedup, and selects up to `max_cycles` (28) R3a seats strictly by pure
    /// spread + pure short-hop floors under `D1-F` (ZERO capacity or depth ranking!).
    pub fn select(req: &UnifiedSeatSelectionRequest<'_>) -> UnifiedSeatSelectionResult {
        Self::select_with_pure_hop_floors(
            req,
            default_pure_two_hop_floor(req.max_cycles),
            default_pure_three_hop_floor(req.max_cycles),
        )
    }

    /// Same pure-spread `D1-F` seat selection with explicit `(two_hop_floor, three_hop_floor)`
    /// pure-hop floors (ZERO capacity/depth influence; used for deterministic A/B verification).
    pub fn select_with_pure_hop_floors(
        req: &UnifiedSeatSelectionRequest<'_>,
        two_hop_floor: usize,
        three_hop_floor: usize,
    ) -> UnifiedSeatSelectionResult {
        // D1-F: retired compatibility flag unconditionally ignored (ZERO effect).
        let _ = req.use_two_sided_capacity;

        let raw_cycles: Vec<EnumeratedCycleCandidate> = req
            .cycles
            .iter()
            .map(UnifiedEnumCycle::to_enumerated_candidate)
            .collect();
        let scan_cap = if req.distinct_scan_cap == 0 {
            DEFAULT_UNIFIED_SCAN_CAP
        } else {
            req.distinct_scan_cap
        };
        let ranked_candidates = bucket_and_rank_enumerated_cycles(raw_cycles, scan_cap);

        let prep = prepare_r3a_seat_selection(&R3aSeatPrepInput {
            ranked_candidates: &ranked_candidates,
            pre_filter_reasons: &[],
            index: req.index,
            active_quotes: req.active_quotes,
            base_quotes: req.base_quotes,
            token_marks: req.token_marks,
            weth_address: req.weth_address,
            disabled_edge_ids: req.disabled_edge_ids,
            rejected_pool_instance_keys: req.rejected_pool_instance_keys,
            touched_instance_keys: req.touched_instance_keys,
            incumbent_route_edge_ids: req.incumbent_route_edge_ids,
            max_cycles: req.max_cycles,
            distinct_scan_cap: req.distinct_scan_cap,
            multi_cycle_packing_enabled: req.multi_cycle_packing_enabled,
            requested_fine_top_k: req.requested_fine_top_k,
        });

        let zero_cap = BigUint::from(0u32);
        let seat_inputs: Vec<R3aSeatCandidateInput> = prep
            .candidates
            .iter()
            .map(|c| R3aSeatCandidateInput {
                edge_ids: c.edge_ids.clone(),
                pool_set_key: c.pool_set_key.clone(),
                spread_bps: c.spread_bps,
                capacity_weth: zero_cap.clone(),
                pre_filter_reason: c.pre_filter_reason.map(to_closure_filter_reason),
            })
            .collect();
        let synth = prep
            .synthesized_incumbent
            .as_ref()
            .map(|c| R3aSeatCandidateInput {
                edge_ids: c.edge_ids.clone(),
                pool_set_key: c.pool_set_key.clone(),
                spread_bps: c.spread_bps,
                capacity_weth: zero_cap.clone(),
                pre_filter_reason: None,
            });
        let seat_out = select_r3a_seats_with_pure_hop_floors(
            &seat_inputs,
            &R3aSeatSelectionConfig {
                max_cycles: prep.max_cycles,
                distinct_scan_cap: prep.distinct_scan_cap,
                has_capacity: false,
                incumbent_route_keys: prep.incumbent_route_keys.clone(),
                synthesized_incumbent: synth,
            },
            two_hop_floor,
            three_hop_floor,
        );
        let mapped_reasons: Vec<Option<SeatFilterReason>> = seat_out
            .filter_reasons
            .iter()
            .map(|r| r.map(from_closure_filter_reason))
            .collect();
        let finalized = post_process_r3a_seats(&prep, &seat_out.selected_indices, &mapped_reasons);
        let recorded_facts: Vec<RecordedEnumCandidateFact> = finalized
            .enum_candidate_facts
            .iter()
            .map(|f| RecordedEnumCandidateFact {
                edge_ids: f.edge_ids.clone(),
                hops: f.hops as u64,
                in_bucket_rank: f.in_bucket_rank as u64,
                merged_rank: f.merged_rank as u64,
                spread_bps: f.spread_bps,
                selected: f.selected,
                filter_reason: f.filter_reason.map(|r| r.as_str().to_string()),
            })
            .collect();

        UnifiedSeatSelectionResult {
            ranked_candidates,
            finalized,
            recorded_facts,
            distinct_pool_count: seat_out.distinct_pool_count,
            incumbent_explicitly_invalidated: prep.incumbent_explicitly_invalidated,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::econ_rules::EdgeTopologyRecord;

    #[test]
    fn d1_f_selector_ignores_use_two_sided_capacity_depth_score_and_marks() {
        let weth = Address::repeat_byte(0xc0);
        let tok_a = Address::repeat_byte(0xd1);
        let tok_b = Address::repeat_byte(0xd2);

        let build_index = |d1: Option<f64>, d2: Option<f64>| {
            EdgeTopologyIndex::from_records(vec![
                EdgeTopologyRecord {
                    edge_id: "e1_a".into(),
                    instance_key: "pool-1".into(),
                    token_in: weth,
                    token_out: tok_a,
                    conversion: true,
                    leaves_standing_position: false,
                    resources: vec!["pool-1".into()],
                    conflict_resources: vec!["pool-1".into()],
                    depth_score: d1,
                },
                EdgeTopologyRecord {
                    edge_id: "e1_b".into(),
                    instance_key: "pool-2".into(),
                    token_in: tok_a,
                    token_out: weth,
                    conversion: true,
                    leaves_standing_position: false,
                    resources: vec!["pool-2".into()],
                    conflict_resources: vec!["pool-2".into()],
                    depth_score: d1,
                },
                EdgeTopologyRecord {
                    edge_id: "e2_a".into(),
                    instance_key: "pool-3".into(),
                    token_in: weth,
                    token_out: tok_b,
                    conversion: true,
                    leaves_standing_position: false,
                    resources: vec!["pool-3".into()],
                    conflict_resources: vec!["pool-3".into()],
                    depth_score: d2,
                },
                EdgeTopologyRecord {
                    edge_id: "e2_b".into(),
                    instance_key: "pool-4".into(),
                    token_in: tok_b,
                    token_out: weth,
                    conversion: true,
                    leaves_standing_position: false,
                    resources: vec!["pool-4".into()],
                    conflict_resources: vec!["pool-4".into()],
                    depth_score: d2,
                },
            ])
        };

        let cycles = vec![
            UnifiedEnumCycle {
                edge_slots: vec![0, 1],
                edge_ids: vec!["e1_a".into(), "e1_b".into()],
                hops: 2,
                spread_num: BigUint::from(105u32),
                spread_den: BigUint::from(100u32),
                spread_bps: 500.0,
            },
            UnifiedEnumCycle {
                edge_slots: vec![2, 3],
                edge_ids: vec!["e2_a".into(), "e2_b".into()],
                hops: 2,
                spread_num: BigUint::from(102u32),
                spread_den: BigUint::from(100u32),
                spread_bps: 200.0,
            },
        ];

        let mut quotes = HashMap::new();
        quotes.insert("e1_a".into(), (U256::from(100u64), U256::from(105u64)));
        quotes.insert("e1_b".into(), (U256::from(105u64), U256::from(105u64)));
        quotes.insert(
            "e2_a".into(),
            (
                U256::from(100_000_000_000_000_000_000u128),
                U256::from(102_000_000_000_000_000_000u128),
            ),
        );
        quotes.insert(
            "e2_b".into(),
            (
                U256::from(102_000_000_000_000_000_000u128),
                U256::from(102_000_000_000_000_000_000u128),
            ),
        );

        let idx_a = build_index(None, Some(f64::MAX));
        let idx_b = build_index(Some(f64::MAX), Some(f64::NAN));
        let mut marks = BTreeMap::new();
        marks.insert(weth, TokenMarkRate::one());
        marks.insert(tok_a, TokenMarkRate::one());
        marks.insert(tok_b, TokenMarkRate::one());
        let empty_marks = BTreeMap::new();

        // Retired helper always returns 0.
        assert_eq!(
            estimate_cycle_two_sided_capacity_weth(
                &["e2_a".into(), "e2_b".into()],
                &idx_a,
                &quotes,
                &HashMap::new(),
                &marks,
                weth,
            ),
            BigUint::from(0u32)
        );

        let res_a = UnifiedSeatSelector::select(&UnifiedSeatSelectionRequest {
            cycles: &cycles,
            index: &idx_a,
            active_quotes: &quotes,
            base_quotes: &HashMap::new(),
            token_marks: &marks,
            extra_marks: &empty_marks,
            weth_address: weth,
            disabled_edge_ids: &BTreeSet::new(),
            rejected_pool_instance_keys: &HashSet::new(),
            touched_instance_keys: &HashSet::new(),
            incumbent_route_edge_ids: None,
            max_cycles: 1,
            distinct_scan_cap: 112,
            multi_cycle_packing_enabled: true,
            requested_fine_top_k: None,
            use_two_sided_capacity: true,
        });
        let res_b = UnifiedSeatSelector::select(&UnifiedSeatSelectionRequest {
            cycles: &cycles,
            index: &idx_b,
            active_quotes: &quotes,
            base_quotes: &HashMap::new(),
            token_marks: &empty_marks,
            extra_marks: &empty_marks,
            weth_address: weth,
            disabled_edge_ids: &BTreeSet::new(),
            rejected_pool_instance_keys: &HashSet::new(),
            touched_instance_keys: &HashSet::new(),
            incumbent_route_edge_ids: None,
            max_cycles: 1,
            distinct_scan_cap: 112,
            multi_cycle_packing_enabled: true,
            requested_fine_top_k: None,
            use_two_sided_capacity: false,
        });

        // Higher-spread cycle wins Seat #1 regardless of 1e18x larger quote/depth on cycle 2!
        assert_eq!(res_a.finalized.selected_seats.len(), 1);
        assert_eq!(
            res_a.finalized.selected_seats[0].edge_ids,
            vec!["e1_a".to_string(), "e1_b".to_string()]
        );
        assert_eq!(res_a.ranked_candidates, res_b.ranked_candidates);
        assert_eq!(res_a.finalized, res_b.finalized);
        assert_eq!(res_a.recorded_facts, res_b.recorded_facts);
    }
}
