//! Stage 4 Unified 28-Seat Selector (`UnifiedSeatSelector`) with R-24 dual-sided min-depth
//! capacity valuation, independent 4-hop bucket ranking, reject-cache filtering, and post-dedup
//! Seat #1 incumbent preservation.
//!
//! `#![forbid(unsafe_code)]`; ZERO runtime `.unwrap()`/`.expect()`.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use alloy_primitives::{Address, U256};
use mev_contracts::recording_facts::RecordedEnumCandidateFact;
use num_bigint::BigUint;

use crate::closure::{
    canonical_cycle_route_key, select_r3a_seats, R3aFilterReason, R3aSeatCandidateInput,
    R3aSeatSelectionConfig,
};
use crate::econ_rules::{
    bucket_and_rank_enumerated_cycles, convert_token_amount_to_weth_wei,
    estimate_cycle_capacity_weth, post_process_r3a_seats, prepare_r3a_seat_selection,
    EdgeTopologyIndex, EnumeratedCycleCandidate, FinalizedR3aSeats, R3aSeatPrepInput,
    RankedCycleCandidate, SeatFilterReason, TokenMarkRate, MAX_DEPTH_SCORE_MULTIPLIER,
};

use super::kernel::UnifiedEnumCycle;
use super::table::u256_to_biguint;

/// Default maximum R3a seats selected per frame (28 seats).
pub const DEFAULT_UNIFIED_MAX_SEATS: usize = 28;
/// Default distinct candidate scan cap before seat selection (112).
pub const DEFAULT_UNIFIED_SCAN_CAP: usize = 112;

/// R-24: Two-sided min-depth cycle capacity valuation.
///
/// For each leg in the cycle:
/// - Values BOTH `in_weth = value(token_in, amount_in)` AND `out_weth = value(token_out, amount_out)`;
/// - Takes `leg_weth = min(in_weth, out_weth)` whenever both sides have positive marks (falling back
///   to whichever side is valued if only one side is marked), catching BOTH tiny-input dust quotes
///   AND tiny-output dust zombie pools;
/// - Multiplies `bottleneck_weth * clamp(trunc(min_positive_depth_score), 1, 100_000)` (skipping
///   missing/`NaN`/`<= 0` scores so unannotated legs never zero out scored legs).
pub fn estimate_cycle_two_sided_capacity_weth(
    edge_ids: &[String],
    index: &EdgeTopologyIndex,
    active_quotes: &HashMap<String, (U256, U256)>,
    base_quotes: &HashMap<String, (U256, U256)>,
    token_marks: &BTreeMap<Address, TokenMarkRate>,
    weth_address: Address,
) -> BigUint {
    let mut bottleneck: Option<U256> = None;
    let mut min_positive_score: Option<f64> = None;

    for eid in edge_ids {
        let Some(edge_rec) = index.get_edge(eid) else {
            continue;
        };
        let Some((amt_in, amt_out)) = active_quotes
            .get(eid)
            .or_else(|| base_quotes.get(eid))
            .copied()
        else {
            continue;
        };
        if amt_in.is_zero() || amt_out.is_zero() {
            return BigUint::from(0u32);
        }
        let in_weth = convert_token_amount_to_weth_wei(
            edge_rec.token_in,
            amt_in,
            token_marks.get(&edge_rec.token_in),
            weth_address,
        );
        let out_weth = convert_token_amount_to_weth_wei(
            edge_rec.token_out,
            amt_out,
            token_marks.get(&edge_rec.token_out),
            weth_address,
        );

        let leg_weth_opt = match (in_weth, out_weth) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };
        let Some(leg_weth) = leg_weth_opt else {
            continue;
        };
        if leg_weth.is_zero() {
            return BigUint::from(0u32);
        }
        bottleneck = Some(match bottleneck {
            None => leg_weth,
            Some(cur) => cur.min(leg_weth),
        });
        if let Some(score) = edge_rec.depth_score {
            if score.is_finite() && score > 0.0 {
                min_positive_score = Some(match min_positive_score {
                    None => score,
                    Some(cur) => cur.min(score),
                });
            }
        }
    }

    let Some(bn) = bottleneck else {
        return BigUint::from(0u32);
    };
    let depth_multiplier = match min_positive_score {
        Some(s) => {
            let truncated = s.trunc();
            if truncated >= MAX_DEPTH_SCORE_MULTIPLIER as f64 {
                MAX_DEPTH_SCORE_MULTIPLIER
            } else if truncated <= 1.0 {
                1u64
            } else {
                truncated as u64
            }
        }
        None => 1u64,
    };
    u256_to_biguint(bn) * BigUint::from(depth_multiplier)
}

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
    /// When `true` (default), uses R-24 two-sided `min(in_weth, out_weth) * min(depth_score)`.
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
    /// Buckets enumerated cycles (independent 4-hop bucket), scores capacities with R-24
    /// two-sided min-depth valuation, preserves/synthesizes Seat #1 incumbents post-dedup,
    /// and selects up to `max_cycles` (28) R3a seats.
    pub fn select(req: &UnifiedSeatSelectionRequest<'_>) -> UnifiedSeatSelectionResult {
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

        let merged_marks_owned;
        let seat_marks: &BTreeMap<Address, TokenMarkRate> = if req.extra_marks.is_empty() {
            req.token_marks
        } else {
            let mut merged = req.token_marks.clone();
            for (&addr, rate) in req.extra_marks {
                merged.entry(addr).or_insert_with(|| rate.clone());
            }
            merged_marks_owned = merged;
            &merged_marks_owned
        };

        let mut prep = prepare_r3a_seat_selection(&R3aSeatPrepInput {
            ranked_candidates: &ranked_candidates,
            pre_filter_reasons: &[],
            index: req.index,
            active_quotes: req.active_quotes,
            base_quotes: req.base_quotes,
            token_marks: seat_marks,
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

        // Upgrade candidate & synthesized incumbent capacities to R-24 two-sided min-depth
        // capacity valuation when enabled (penalizing both tiny-in and tiny-out zombie pools).
        if req.use_two_sided_capacity {
            for cand in &mut prep.candidates {
                cand.capacity_weth = estimate_cycle_two_sided_capacity_weth(
                    &cand.edge_ids,
                    req.index,
                    req.active_quotes,
                    req.base_quotes,
                    seat_marks,
                    req.weth_address,
                );
            }
            if let Some(ref mut synth) = prep.synthesized_incumbent {
                synth.capacity_weth = estimate_cycle_two_sided_capacity_weth(
                    &synth.edge_ids,
                    req.index,
                    req.active_quotes,
                    req.base_quotes,
                    seat_marks,
                    req.weth_address,
                );
            }
        } else {
            for cand in &mut prep.candidates {
                cand.capacity_weth = estimate_cycle_capacity_weth(
                    &cand.edge_ids,
                    req.index,
                    req.active_quotes,
                    req.base_quotes,
                    seat_marks,
                    req.weth_address,
                );
            }
        }

        let seat_inputs: Vec<R3aSeatCandidateInput> = prep
            .candidates
            .iter()
            .map(|c| R3aSeatCandidateInput {
                edge_ids: c.edge_ids.clone(),
                pool_set_key: c.pool_set_key.clone(),
                spread_bps: c.spread_bps,
                capacity_weth: c.capacity_weth.clone(),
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
                capacity_weth: c.capacity_weth.clone(),
                pre_filter_reason: None,
            });
        let seat_out = select_r3a_seats(
            &seat_inputs,
            &R3aSeatSelectionConfig {
                max_cycles: prep.max_cycles,
                distinct_scan_cap: prep.distinct_scan_cap,
                has_capacity: prep.has_capacity,
                incumbent_route_keys: prep.incumbent_route_keys.clone(),
                synthesized_incumbent: synth,
            },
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
    fn r24_two_sided_capacity_zeroes_marked_sub_wei_dust_legs_never_falls_back_to_deep_side() {
        let weth = Address::repeat_byte(0xc0);
        let tok_marked_dust = Address::repeat_byte(0xd1);
        let tok_marked_dust_2 = Address::repeat_byte(0xd2);
        let tok_unmarked = Address::repeat_byte(0xe1);

        // Mark rate: 1 unit of dust token = 1 / 1_000_000 WETH wei, so amt=100 floor-converts to Some(0)!
        let tiny_mark = TokenMarkRate {
            num: BigUint::from(1u64),
            den: BigUint::from(1_000_000u64),
        };
        let mut marks = BTreeMap::new();
        marks.insert(tok_marked_dust, tiny_mark.clone());
        marks.insert(tok_marked_dust_2, tiny_mark);

        let edges = vec![
            EdgeTopologyRecord {
                edge_id: "leg-in-deep-out-dust".to_string(),
                instance_key: "pool-1".to_string(),
                token_in: weth,
                token_out: tok_marked_dust,
                conversion: true,
                leaves_standing_position: false,
                resources: vec!["pool-1".to_string()],
                conflict_resources: vec!["pool-1".to_string()],
                depth_score: Some(10.0),
            },
            EdgeTopologyRecord {
                edge_id: "leg-both-marked-dust".to_string(),
                instance_key: "pool-2".to_string(),
                token_in: tok_marked_dust,
                token_out: tok_marked_dust_2,
                conversion: true,
                leaves_standing_position: false,
                resources: vec!["pool-2".to_string()],
                conflict_resources: vec!["pool-2".to_string()],
                depth_score: Some(10.0),
            },
            EdgeTopologyRecord {
                edge_id: "leg-deep-healthy".to_string(),
                instance_key: "pool-3".to_string(),
                token_in: weth,
                token_out: tok_unmarked,
                conversion: true,
                leaves_standing_position: false,
                resources: vec!["pool-3".to_string()],
                conflict_resources: vec!["pool-3".to_string()],
                depth_score: Some(5.0),
            },
            EdgeTopologyRecord {
                edge_id: "leg-both-unmarked".to_string(),
                instance_key: "pool-4".to_string(),
                token_in: tok_unmarked,
                token_out: Address::repeat_byte(0xe2),
                conversion: true,
                leaves_standing_position: false,
                resources: vec!["pool-4".to_string()],
                conflict_resources: vec!["pool-4".to_string()],
                depth_score: None,
            },
        ];
        let index = EdgeTopologyIndex::from_records(edges);

        let deep_weth = U256::from(10_000_000_000_000_000_000u128); // 10 WETH
        let sub_wei_dust_amt = U256::from(100u64); // 100 * 1 / 1_000_000 == 0 wei (marked Some(0))

        let mut quotes = HashMap::new();
        quotes.insert("leg-in-deep-out-dust".to_string(), (deep_weth, sub_wei_dust_amt));
        quotes.insert(
            "leg-both-marked-dust".to_string(),
            (sub_wei_dust_amt, sub_wei_dust_amt),
        );
        quotes.insert("leg-deep-healthy".to_string(), (deep_weth, deep_weth));
        quotes.insert("leg-both-unmarked".to_string(), (deep_weth, deep_weth));
        let empty_base = HashMap::new();

        // Case 1: marked out_weth == Some(0) with deep in_weth -> MUST return 0, NOT fall back to 10 WETH!
        let cap1 = estimate_cycle_two_sided_capacity_weth(
            &["leg-in-deep-out-dust".to_string()],
            &index,
            &quotes,
            &empty_base,
            &marks,
            weth,
        );
        assert_eq!(
            cap1,
            BigUint::from(0u32),
            "marked sub-wei dust out_weth=Some(0) must cap cycle capacity at 0"
        );

        // Case 2: marked Some(0)/Some(0) dust leg alongside deep healthy leg -> MUST return 0!
        let cap2 = estimate_cycle_two_sided_capacity_weth(
            &[
                "leg-deep-healthy".to_string(),
                "leg-both-marked-dust".to_string(),
            ],
            &index,
            &quotes,
            &empty_base,
            &marks,
            weth,
        );
        assert_eq!(
            cap2,
            BigUint::from(0u32),
            "marked Some(0)/Some(0) dust leg must NOT be skipped to inherit deep leg's capacity"
        );

        // Case 3: genuinely unmarked None/None leg paired with marked deep leg -> skips None leg, keeps 10 WETH * 5!
        let cap3 = estimate_cycle_two_sided_capacity_weth(
            &[
                "leg-deep-healthy".to_string(),
                "leg-both-unmarked".to_string(),
            ],
            &index,
            &quotes,
            &empty_base,
            &marks,
            weth,
        );
        assert_eq!(cap3, u256_to_biguint(deep_weth) * BigUint::from(5u64));
    }
}
