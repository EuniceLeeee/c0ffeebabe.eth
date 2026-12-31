//! Stage 4 Unified 28-Seat Selector (`UnifiedSeatSelector`) under `D1-F` (Capacity & Depth
//! Zero-Influence Invariant): pure-spread ranking, independent 4-hop bucket ranking, pure-spread
//! short-hop protection floors, pure-topology two-pass `>= 3`-hop unordered pool-pair diversity
//! capping ([`MAX_3HOP_SEATS_PER_POOL_PAIR`]) + `<= 2`-hop per-pool crowding capping
//! ([`MAX_2HOP_SEATS_PER_POOL`] on Cartesian repeats / [`MAX_2HOP_NOVEL_UNWIND_SEATS_PER_POOL`] on
//! novel-pool discovery with `>= 80%` single-dominant-hub exemption) with lossless tiered
//! backfill, reject-cache filtering, and post-dedup Seat #1 incumbent preservation (ZERO
//! single-sided/two-sided capacity or `depth_score` ranking!).
//!
//! `#![forbid(unsafe_code)]`; ZERO runtime `.unwrap()`/`.expect()`.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use alloy_primitives::{Address, U256};
use mev_contracts::recording_facts::RecordedEnumCandidateFact;
use num_bigint::BigUint;

use crate::closure::{
    canonical_cycle_route_key, default_pure_three_hop_floor, default_pure_two_hop_floor,
    select_r3a_seats_with_pure_hop_floors_and_pool_caps_and_token_pairs, R3aFilterReason,
    R3aSeatCandidateInput, R3aSeatSelectionConfig,
};
pub use crate::closure::{
    DOMINANT_2HOP_HUB_EXEMPT_PCT, MAX_2HOP_NOVEL_UNWIND_SEATS_PER_POOL, MAX_2HOP_SEATS_PER_POOL,
    MAX_3HOP_SEATS_PER_POOL_PAIR,
};
pub use crate::econ_rules::estimate_cycle_two_sided_capacity_weth;
use crate::econ_rules::{
    bucket_and_rank_enumerated_cycles, post_process_r3a_seats,
    prepare_r3a_seat_selection_with_maker_buckets, EdgeTopologyIndex, EnumeratedCycleCandidate,
    FinalizedR3aSeats, MakerBucketSeatConfig, R3aSeatPrepInput, RankedCycleCandidate,
    SeatFilterReason, TokenMarkRate,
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
        Self::select_with_maker_buckets(req, None)
    }

    /// Same unified `D1-F` 28-seat selection with optional `maker_buckets` (3-bucket
    /// single-maker / cross-maker reliability-weighted quotas via
    /// [`prepare_r3a_seat_selection_with_maker_buckets`]; `None` is bit-identical to [`Self::select`]).
    pub fn select_with_maker_buckets(
        req: &UnifiedSeatSelectionRequest<'_>,
        maker_buckets: Option<&MakerBucketSeatConfig<'_>>,
    ) -> UnifiedSeatSelectionResult {
        Self::select_with_pure_hop_floors_and_pool_caps_and_maker_buckets(
            req,
            default_pure_two_hop_floor(req.max_cycles),
            default_pure_three_hop_floor(req.max_cycles),
            Some(MAX_3HOP_SEATS_PER_POOL_PAIR),
            Some(MAX_2HOP_SEATS_PER_POOL),
            maker_buckets,
        )
    }

    /// Same pure-spread `D1-F` seat selection with explicit `(two_hop_floor, three_hop_floor)`
    /// pure-hop floors and the default two-pass pure-topology diversity caps
    /// ([`MAX_3HOP_SEATS_PER_POOL_PAIR`] + [`MAX_2HOP_SEATS_PER_POOL`]) (ZERO capacity/depth
    /// influence; used for deterministic A/B verification).
    pub fn select_with_pure_hop_floors(
        req: &UnifiedSeatSelectionRequest<'_>,
        two_hop_floor: usize,
        three_hop_floor: usize,
    ) -> UnifiedSeatSelectionResult {
        Self::select_with_pure_hop_floors_and_pool_caps(
            req,
            two_hop_floor,
            three_hop_floor,
            Some(MAX_3HOP_SEATS_PER_POOL_PAIR),
            Some(MAX_2HOP_SEATS_PER_POOL),
        )
    }

    /// Same pure-spread `D1-F` seat selection with explicit `(two_hop_floor, three_hop_floor)`
    /// pure-hop floors and optional crowding caps (`Some(MAX_3HOP_SEATS_PER_POOL_PAIR)` in
    /// production, paired with `Some(MAX_2HOP_SEATS_PER_POOL)`; `None` disables both caps for
    /// uncapped ablations; ZERO capacity/depth influence).
    pub fn select_with_pure_hop_floors_and_pool_pair_cap(
        req: &UnifiedSeatSelectionRequest<'_>,
        two_hop_floor: usize,
        three_hop_floor: usize,
        max_3hop_seats_per_pool_pair: Option<usize>,
    ) -> UnifiedSeatSelectionResult {
        let max_2hop_seats_per_pool = max_3hop_seats_per_pool_pair.map(|_| MAX_2HOP_SEATS_PER_POOL);
        Self::select_with_pure_hop_floors_and_pool_caps(
            req,
            two_hop_floor,
            three_hop_floor,
            max_3hop_seats_per_pool_pair,
            max_2hop_seats_per_pool,
        )
    }

    /// Same pure-spread `D1-F` seat selection with explicit `(two_hop_floor, three_hop_floor)`
    /// pure-hop floors and independent optional `>= 3`-hop pool-pair cap
    /// (`max_3hop_seats_per_pool_pair`) and `<= 2`-hop per-pool crowding cap
    /// (`max_2hop_seats_per_pool`, with `>= 80%` single-dominant-hub exemption; ZERO
    /// capacity/depth influence).
    pub fn select_with_pure_hop_floors_and_pool_caps(
        req: &UnifiedSeatSelectionRequest<'_>,
        two_hop_floor: usize,
        three_hop_floor: usize,
        max_3hop_seats_per_pool_pair: Option<usize>,
        max_2hop_seats_per_pool: Option<usize>,
    ) -> UnifiedSeatSelectionResult {
        Self::select_with_pure_hop_floors_and_pool_caps_and_maker_buckets(
            req,
            two_hop_floor,
            three_hop_floor,
            max_3hop_seats_per_pool_pair,
            max_2hop_seats_per_pool,
            None,
        )
    }

    fn select_with_pure_hop_floors_and_pool_caps_and_maker_buckets(
        req: &UnifiedSeatSelectionRequest<'_>,
        two_hop_floor: usize,
        three_hop_floor: usize,
        max_3hop_seats_per_pool_pair: Option<usize>,
        max_2hop_seats_per_pool: Option<usize>,
        maker_buckets: Option<&MakerBucketSeatConfig<'_>>,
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

        let prep = prepare_r3a_seat_selection_with_maker_buckets(
            &R3aSeatPrepInput {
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
            },
            maker_buckets,
        );

        let unordered_pair_for = |edge_ids: &[String]| -> Option<(Address, Address)> {
            if edge_ids.len() > 2 {
                return None;
            }
            let e = edge_ids.first().and_then(|eid| req.index.get_edge(eid))?;
            Some(if e.token_in <= e.token_out {
                (e.token_in, e.token_out)
            } else {
                (e.token_out, e.token_in)
            })
        };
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
        let seat_token_pairs: Vec<Option<(Address, Address)>> = prep
            .candidates
            .iter()
            .map(|c| unordered_pair_for(&c.edge_ids))
            .collect();
        let synth_token_pair = prep
            .synthesized_incumbent
            .as_ref()
            .and_then(|c| unordered_pair_for(&c.edge_ids));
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
        let seat_out = select_r3a_seats_with_pure_hop_floors_and_pool_caps_and_token_pairs(
            &seat_inputs,
            Some(&seat_token_pairs),
            &R3aSeatSelectionConfig {
                max_cycles: prep.max_cycles,
                distinct_scan_cap: prep.distinct_scan_cap,
                has_capacity: false,
                incumbent_route_keys: prep.incumbent_route_keys.clone(),
                synthesized_incumbent: synth,
            },
            synth_token_pair,
            two_hop_floor,
            three_hop_floor,
            max_3hop_seats_per_pool_pair,
            max_2hop_seats_per_pool,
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

    #[test]
    fn c14_2_unified_selector_pool_pair_diversity_and_d1_f_invariance() {
        let weth = Address::repeat_byte(0xc0);
        let tok_u = Address::repeat_byte(0xd1);
        let tok_mid = Address::repeat_byte(0xd2);

        let build_records = |extreme_depth: bool| -> Vec<EdgeTopologyRecord> {
            let mut recs = Vec::new();
            let depth_for = |i: usize| {
                if extreme_depth {
                    if i.is_multiple_of(2) {
                        Some(f64::MAX)
                    } else {
                        Some(f64::NAN)
                    }
                } else {
                    None
                }
            };
            // Shared hub leg WETH -> tok_u and shared intermediate leg tok_u -> tok_mid
            recs.push(EdgeTopologyRecord {
                edge_id: "e_hub_u".into(),
                instance_key: "pool_hub".into(),
                token_in: weth,
                token_out: tok_u,
                conversion: true,
                leaves_standing_position: false,
                resources: vec!["pool_hub".into()],
                conflict_resources: vec!["pool_hub".into()],
                depth_score: depth_for(0),
            });
            recs.push(EdgeTopologyRecord {
                edge_id: "e_u_mid".into(),
                instance_key: "pool_mid".into(),
                token_in: tok_u,
                token_out: tok_mid,
                conversion: true,
                leaves_standing_position: false,
                resources: vec!["pool_mid".into()],
                conflict_resources: vec!["pool_mid".into()],
                depth_score: depth_for(1),
            });
            for i in 0..14usize {
                recs.push(EdgeTopologyRecord {
                    edge_id: format!("e_leaf_{i}"),
                    instance_key: format!("pool_leaf_{i:02}"),
                    token_in: tok_mid,
                    token_out: weth,
                    conversion: true,
                    leaves_standing_position: false,
                    resources: vec![format!("pool_leaf_{i:02}")],
                    conflict_resources: vec![format!("pool_leaf_{i:02}")],
                    depth_score: depth_for(i + 2),
                });
            }
            for i in 0..12usize {
                recs.push(EdgeTopologyRecord {
                    edge_id: format!("e_pub2_{i}"),
                    instance_key: format!("pool_pub2_{i:02}"),
                    token_in: tok_u,
                    token_out: weth,
                    conversion: true,
                    leaves_standing_position: false,
                    resources: vec![format!("pool_pub2_{i:02}")],
                    conflict_resources: vec![format!("pool_pub2_{i:02}")],
                    depth_score: depth_for(i + 20),
                });
            }
            recs.push(EdgeTopologyRecord {
                edge_id: "e_tri2".into(),
                instance_key: "pool_tri2".into(),
                token_in: tok_u,
                token_out: weth,
                conversion: true,
                leaves_standing_position: false,
                resources: vec!["pool_tri2".into()],
                conflict_resources: vec!["pool_tri2".into()],
                depth_score: depth_for(99),
            });
            // 14 diverse 3-hop cycles on independent pools so Pass 1 fills all 28 seats
            for i in 0..14usize {
                let t1 = Address::repeat_byte(0x20 + i as u8);
                let t2 = Address::repeat_byte(0x40 + i as u8);
                for (step, (tin, tout, suf)) in [
                    (weth, t1, "a"),
                    (t1, t2, "b"),
                    (t2, weth, "c"),
                ]
                .into_iter()
                .enumerate()
                {
                    let pk = format!("pool_div_{i:02}_{suf}");
                    recs.push(EdgeTopologyRecord {
                        edge_id: format!("e_div_{i}_{suf}"),
                        instance_key: pk.clone(),
                        token_in: tin,
                        token_out: tout,
                        conversion: true,
                        leaves_standing_position: false,
                        resources: vec![pk.clone()],
                        conflict_resources: vec![pk],
                        depth_score: depth_for(i * 3 + step + 40),
                    });
                }
            }
            recs
        };

        let mut cycles = Vec::new();
        let mut quotes = HashMap::new();
        let mut slot = 0u32;
        // 14 crowded 3-hop cycles sharing `(pool_hub, pool_mid)` (spread 80..67 bps)
        for i in 0..14usize {
            let num = 10_080u32 - i as u32;
            cycles.push(UnifiedEnumCycle {
                edge_slots: vec![slot, slot + 1, slot + 2],
                edge_ids: vec!["e_hub_u".into(), "e_u_mid".into(), format!("e_leaf_{i}")],
                hops: 3,
                spread_num: BigUint::from(num),
                spread_den: BigUint::from(10_000u32),
                spread_bps: (num - 10_000) as f64,
            });
            slot += 3;
        }
        // 12 higher-spread 2-hop cycles on `pool_hub` (spread 50..39 bps)
        for i in 0..12usize {
            let num = 10_050u32 - i as u32;
            cycles.push(UnifiedEnumCycle {
                edge_slots: vec![slot, slot + 1],
                edge_ids: vec!["e_hub_u".into(), format!("e_pub2_{i}")],
                hops: 2,
                spread_num: BigUint::from(num),
                spread_den: BigUint::from(10_000u32),
                spread_bps: (num - 10_000) as f64,
            });
            slot += 2;
        }
        // 2-hop #13: target unwind `pool_hub + pool_tri2` (spread 30 bps)
        let tri2_edges = vec!["e_hub_u".to_string(), "e_tri2".to_string()];
        cycles.push(UnifiedEnumCycle {
            edge_slots: vec![slot, slot + 1],
            edge_ids: tri2_edges.clone(),
            hops: 2,
            spread_num: BigUint::from(10_030u32),
            spread_den: BigUint::from(10_000u32),
            spread_bps: 30.0,
        });
        slot += 2;
        // 14 diverse 3-hop cycles (spread 25..12 bps)
        for i in 0..14usize {
            let num = 10_025u32 - i as u32;
            cycles.push(UnifiedEnumCycle {
                edge_slots: vec![slot, slot + 1, slot + 2],
                edge_ids: vec![
                    format!("e_div_{i}_a"),
                    format!("e_div_{i}_b"),
                    format!("e_div_{i}_c"),
                ],
                hops: 3,
                spread_num: BigUint::from(num),
                spread_den: BigUint::from(10_000u32),
                spread_bps: (num - 10_000) as f64,
            });
            slot += 3;
        }
        quotes.insert(
            "e_hub_u".into(),
            (U256::from(1_000u64), U256::from(1_000u64)),
        );

        let idx_clean = EdgeTopologyIndex::from_records(build_records(false));
        let idx_extreme = EdgeTopologyIndex::from_records(build_records(true));
        let empty_marks = BTreeMap::new();
        let mut huge_marks = BTreeMap::new();
        huge_marks.insert(weth, TokenMarkRate::one());
        huge_marks.insert(
            tok_u,
            TokenMarkRate::from_u128(1_000_000_000, 1).expect("rate"),
        );

        let res_clean = UnifiedSeatSelector::select(&UnifiedSeatSelectionRequest {
            cycles: &cycles,
            index: &idx_clean,
            active_quotes: &quotes,
            base_quotes: &HashMap::new(),
            token_marks: &empty_marks,
            extra_marks: &empty_marks,
            weth_address: weth,
            disabled_edge_ids: &BTreeSet::new(),
            rejected_pool_instance_keys: &HashSet::new(),
            touched_instance_keys: &HashSet::new(),
            incumbent_route_edge_ids: None,
            max_cycles: DEFAULT_UNIFIED_MAX_SEATS,
            distinct_scan_cap: DEFAULT_UNIFIED_SCAN_CAP,
            multi_cycle_packing_enabled: true,
            requested_fine_top_k: None,
            use_two_sided_capacity: false,
        });
        let res_perturbed = UnifiedSeatSelector::select(&UnifiedSeatSelectionRequest {
            cycles: &cycles,
            index: &idx_extreme,
            active_quotes: &quotes,
            base_quotes: &HashMap::new(),
            token_marks: &huge_marks,
            extra_marks: &huge_marks,
            weth_address: weth,
            disabled_edge_ids: &BTreeSet::new(),
            rejected_pool_instance_keys: &HashSet::new(),
            touched_instance_keys: &HashSet::new(),
            incumbent_route_edge_ids: None,
            max_cycles: DEFAULT_UNIFIED_MAX_SEATS,
            distinct_scan_cap: DEFAULT_UNIFIED_SCAN_CAP,
            multi_cycle_packing_enabled: true,
            requested_fine_top_k: None,
            use_two_sided_capacity: true,
        });

        assert_eq!(res_clean.finalized.selected_seats.len(), 28);
        assert!(
            res_clean.contains_selected_route(&tri2_edges),
            "UnifiedSeatSelector::select MUST admit `pool_hub|pool_tri2` after capping crowded 3-hop `(pool_hub, pool_mid)` at 2"
        );
        let crowded_selected = res_clean
            .finalized
            .selected_seats
            .iter()
            .filter(|s| s.edge_ids.iter().any(|e| e == "e_u_mid"))
            .count();
        assert_eq!(crowded_selected, MAX_3HOP_SEATS_PER_POOL_PAIR);

        // D1-F invariance: extreme depth_score + marks + use_two_sided_capacity=true -> 100% identical!
        assert_eq!(res_clean.ranked_candidates, res_perturbed.ranked_candidates);
        assert_eq!(res_clean.finalized, res_perturbed.finalized);
        assert_eq!(res_clean.recorded_facts, res_perturbed.recorded_facts);
    }

    #[test]
    fn c14_3_unified_selector_two_hop_pool_diversity_and_d1_f_invariance() {
        let weth = Address::repeat_byte(0xc0);
        let usdt = Address::repeat_byte(0xd1);
        let usdc = Address::repeat_byte(0xd2);
        let usds = Address::repeat_byte(0xd3);

        let build_records = |extreme_depth: bool| -> Vec<EdgeTopologyRecord> {
            let mut recs = Vec::new();
            let depth_for = |i: usize| {
                if extreme_depth {
                    if i.is_multiple_of(2) {
                        Some(f64::MAX)
                    } else {
                        Some(f64::NAN)
                    }
                } else {
                    None
                }
            };
            // 10 makers on WETH->USDT and WETH->USDC
            for m in 0..10usize {
                let mk = format!("1:0xmaker{m:02}");
                recs.push(EdgeTopologyRecord {
                    edge_id: format!("e_m{m}_usdt"),
                    instance_key: mk.clone(),
                    token_in: weth,
                    token_out: usdt,
                    conversion: true,
                    leaves_standing_position: false,
                    resources: vec![mk.clone()],
                    conflict_resources: vec![mk.clone()],
                    depth_score: depth_for(m),
                });
                recs.push(EdgeTopologyRecord {
                    edge_id: format!("e_m{m}_usdc"),
                    instance_key: mk.clone(),
                    token_in: weth,
                    token_out: usdc,
                    conversion: true,
                    leaves_standing_position: false,
                    resources: vec![mk.clone()],
                    conflict_resources: vec![mk],
                    depth_score: depth_for(m + 10),
                });
            }
            // Crowded public 2-hop unwinds (Curve Tricrypto1 + two distinct V4 poolId hooks) + Tricrypto2
            for (eid, ik, tin) in [
                ("e_pub_tri1", "1:0xpub_tri1", usdt),
                (
                    "e_pub_v4_a",
                    "1:0x000000000004444c5dc75cb358380d2e3de08a90:contract-pool-id:0x58de38",
                    usdc,
                ),
                (
                    "e_pub_v4_b",
                    "1:0x000000000004444c5dc75cb358380d2e3de08a90:contract-pool-id:0xdd5df9",
                    usdc,
                ),
                ("e_pub_tri2", "1:0xpub_tri2", usdt),
                ("e_usds_out", "1:0xpub_usds_df79", usds),
            ] {
                recs.push(EdgeTopologyRecord {
                    edge_id: eid.into(),
                    instance_key: ik.into(),
                    token_in: tin,
                    token_out: weth,
                    conversion: true,
                    leaves_standing_position: false,
                    resources: vec![ik.into()],
                    conflict_resources: vec![ik.into()],
                    depth_score: depth_for(50),
                });
            }
            // Intermediate USDC->USDS pools for 12 crowded 3-hop variants
            for i in 0..12usize {
                let ik = format!("1:0xmid_usds_{i:02}");
                recs.push(EdgeTopologyRecord {
                    edge_id: format!("e_mid_usds_{i}"),
                    instance_key: ik.clone(),
                    token_in: usdc,
                    token_out: usds,
                    conversion: true,
                    leaves_standing_position: false,
                    resources: vec![ik.clone()],
                    conflict_resources: vec![ik],
                    depth_score: depth_for(70 + i),
                });
            }
            // 4 extra diverse high-spread 3-hop cycles (so 6 diverse 3-hops + 24 crowded 2-hops = 30 > 28)
            for i in 0..4usize {
                let t1 = Address::repeat_byte(0x30 + i as u8);
                let t2 = Address::repeat_byte(0x50 + i as u8);
                for (step, (tin, tout, suf)) in [(weth, t1, "a"), (t1, t2, "b"), (t2, weth, "c")]
                    .into_iter()
                    .enumerate()
                {
                    let pk = format!("1:0xdiv3_{i:02}_{suf}");
                    recs.push(EdgeTopologyRecord {
                        edge_id: format!("e_d3_{i}_{suf}"),
                        instance_key: pk.clone(),
                        token_in: tin,
                        token_out: tout,
                        conversion: true,
                        leaves_standing_position: false,
                        resources: vec![pk.clone()],
                        conflict_resources: vec![pk],
                        depth_score: depth_for(90 + i * 3 + step),
                    });
                }
            }
            recs
        };

        let mut cycles = Vec::new();
        let mut slot = 0u32;
        // 4 unrelated high-spread 3-hop cycles (spread 34.0..33.7 bps)
        for i in 0..4usize {
            let num = 100_340u32 - i as u32;
            cycles.push(UnifiedEnumCycle {
                edge_slots: vec![slot, slot + 1, slot + 2],
                edge_ids: vec![
                    format!("e_d3_{i}_a"),
                    format!("e_d3_{i}_b"),
                    format!("e_d3_{i}_c"),
                ],
                hops: 3,
                spread_num: BigUint::from(num),
                spread_den: BigUint::from(100_000u32),
                spread_bps: (num - 100_000) as f64 / 10.0,
            });
            slot += 3;
        }
        // 12 crowded 3-hop variants on `(maker0, pub_usds_df79)` (spread 32.0..30.9 bps -> capped at 2)
        for i in 0..12usize {
            let num = 100_320u32 - i as u32;
            cycles.push(UnifiedEnumCycle {
                edge_slots: vec![slot, slot + 1, slot + 2],
                edge_ids: vec![
                    "e_m0_usdc".into(),
                    format!("e_mid_usds_{i}"),
                    "e_usds_out".into(),
                ],
                hops: 3,
                spread_num: BigUint::from(num),
                spread_den: BigUint::from(100_000u32),
                spread_bps: (num - 100_000) as f64 / 10.0,
            });
            slot += 3;
        }
        // 10 crowded 2-hops on `pub_tri1` (spread 25.9..20.5 bps)
        for m in 0..10usize {
            let num = 100_259u32 - (m as u32) * 6;
            cycles.push(UnifiedEnumCycle {
                edge_slots: vec![slot, slot + 1],
                edge_ids: vec![format!("e_m{m}_usdt"), "e_pub_tri1".into()],
                hops: 2,
                spread_num: BigUint::from(num),
                spread_den: BigUint::from(100_000u32),
                spread_bps: (num - 100_000) as f64 / 10.0,
            });
            slot += 2;
        }
        // 14 crowded 2-hops on stale V4 hooks `v4_a` (7x) & `v4_b` (7x) (spread 18.8..15.8 bps)
        for m in 0..7usize {
            let num = 100_188u32 - (m as u32) * 5;
            for v4_edge in ["e_pub_v4_a", "e_pub_v4_b"] {
                cycles.push(UnifiedEnumCycle {
                    edge_slots: vec![slot, slot + 1],
                    edge_ids: vec![format!("e_m{m}_usdc"), v4_edge.into()],
                    hops: 2,
                    spread_num: BigUint::from(num),
                    spread_den: BigUint::from(100_000u32),
                    spread_bps: (num - 100_000) as f64 / 10.0,
                });
                slot += 2;
            }
        }
        // Target 2-hop #25: `maker0 (Goliath):USDT -> pub_tri2` (10.8 bps — 4th 2-hop for maker0!)
        let tri2_edges = vec!["e_m0_usdt".to_string(), "e_pub_tri2".to_string()];
        cycles.push(UnifiedEnumCycle {
            edge_slots: vec![slot, slot + 1],
            edge_ids: tri2_edges.clone(),
            hops: 2,
            spread_num: BigUint::from(100_108u32),
            spread_den: BigUint::from(100_000u32),
            spread_bps: 10.8,
        });
        let quotes: HashMap<String, (U256, U256)> = HashMap::from([(
            "e_m0_usdt".into(),
            (U256::from(1_000u64), U256::from(1_000u64)),
        )]);

        let idx_clean = EdgeTopologyIndex::from_records(build_records(false));
        let idx_extreme = EdgeTopologyIndex::from_records(build_records(true));
        let empty_marks = BTreeMap::new();
        let mut huge_marks = BTreeMap::new();
        huge_marks.insert(weth, TokenMarkRate::one());
        huge_marks.insert(
            usdt,
            TokenMarkRate::from_u128(1_000_000_000, 1).expect("rate"),
        );

        let req_clean = UnifiedSeatSelectionRequest {
            cycles: &cycles,
            index: &idx_clean,
            active_quotes: &quotes,
            base_quotes: &HashMap::new(),
            token_marks: &empty_marks,
            extra_marks: &empty_marks,
            weth_address: weth,
            disabled_edge_ids: &BTreeSet::new(),
            rejected_pool_instance_keys: &HashSet::new(),
            touched_instance_keys: &HashSet::new(),
            incumbent_route_edge_ids: None,
            max_cycles: DEFAULT_UNIFIED_MAX_SEATS,
            distinct_scan_cap: DEFAULT_UNIFIED_SCAN_CAP,
            multi_cycle_packing_enabled: true,
            requested_fine_top_k: None,
            use_two_sided_capacity: false,
        };
        let req_perturbed = UnifiedSeatSelectionRequest {
            index: &idx_extreme,
            token_marks: &huge_marks,
            extra_marks: &huge_marks,
            use_two_sided_capacity: true,
            ..req_clean
        };

        // C14.2 ablation (`cap3 = Some(2), cap2 = None`): 6 diverse 3-hops + 22 crowded 2-hops = 28 -> EVICTS `tri2_edges`!
        let res_c14_2 = UnifiedSeatSelector::select_with_pure_hop_floors_and_pool_caps(
            &req_clean,
            default_pure_two_hop_floor(DEFAULT_UNIFIED_MAX_SEATS),
            default_pure_three_hop_floor(DEFAULT_UNIFIED_MAX_SEATS),
            Some(MAX_3HOP_SEATS_PER_POOL_PAIR),
            None,
        );
        assert_eq!(res_c14_2.finalized.selected_seats.len(), 28);
        assert!(
            !res_c14_2.contains_selected_route(&tri2_edges),
            "C14.2 (cap2=None) must reproduce eviction of `maker0|pub_tri2` by 22 crowded 2-hop public pool seats"
        );

        // C14.3 production `UnifiedSeatSelector::select`: caps crowded 2-hop pools -> ADMITS `maker0|pub_tri2`!
        let res_clean = UnifiedSeatSelector::select(&req_clean);
        let res_perturbed = UnifiedSeatSelector::select(&req_perturbed);
        assert_eq!(res_clean.finalized.selected_seats.len(), 28);
        assert!(
            res_clean.contains_selected_route(&tri2_edges),
            "UnifiedSeatSelector::select MUST admit `maker0|pub_tri2` into Top-28"
        );
        // D1-F invariance: extreme depth_score + marks + use_two_sided_capacity=true -> 100% identical!
        assert_eq!(res_clean.ranked_candidates, res_perturbed.ranked_candidates);
        assert_eq!(res_clean.finalized, res_perturbed.finalized);
        assert_eq!(res_clean.recorded_facts, res_perturbed.recorded_facts);
    }

    #[test]
    fn c14_4_unified_selector_admits_26738063_blockzen_6th_unwind_and_preserves_d1_f() {
        let weth = Address::repeat_byte(0xc0);
        let usdt = Address::repeat_byte(0xd1);
        let tok_mid = Address::repeat_byte(0xd2);

        let build_records = |extreme_depth: bool| -> Vec<EdgeTopologyRecord> {
            let mut recs = Vec::new();
            let depth_for = |i: usize| {
                if extreme_depth {
                    if i.is_multiple_of(2) {
                        Some(f64::MAX)
                    } else {
                        Some(f64::NAN)
                    }
                } else {
                    None
                }
            };
            // 8 makers (including Blockzen, ElZorro, Goliath, Wilbrr, Bebop, c646, fe00, 973f)
            let makers = [
                ("bz", "1:0xmaker_blockzen"),
                ("ez", "1:0xmaker_elzorro"),
                ("go", "1:0xmaker_goliath"),
                ("wb", "1:0xmaker_wilbrr"),
                ("bb", "1:0xmaker_bebop"),
                ("c6", "1:0xmaker_c646"),
                ("fe", "1:0xmaker_fe00"),
                ("97", "1:0xmaker_973f"),
            ];
            for (i, &(tag, ik)) in makers.iter().enumerate() {
                recs.push(EdgeTopologyRecord {
                    edge_id: format!("e_m_{tag}"),
                    instance_key: ik.into(),
                    token_in: weth,
                    token_out: usdt,
                    conversion: true,
                    leaves_standing_position: false,
                    resources: vec![ik.into()],
                    conflict_resources: vec![ik.into()],
                    depth_score: depth_for(i),
                });
            }
            // Shared crowded 3-hop pair pools + 3 diverse 3-hop intermediate pools
            for (eid, ik, tin, tout) in [
                ("e_3h_fb", "1:0xpool_fb17", tok_mid, weth),
                ("e_3h_23", "1:0xpool_23dd", usdt, tok_mid),
                ("e_3h_ef", "1:0xpool_ef69", usdt, tok_mid),
                ("e_3h_3eb3", "1:0xpool_3eb3", usdt, tok_mid),
                ("e_3h_128e", "1:0xpool_128e", usdt, tok_mid),
                ("e_3h_tri2_mid", "1:0xpub_tri2", tok_mid, weth),
            ] {
                recs.push(EdgeTopologyRecord {
                    edge_id: eid.into(),
                    instance_key: ik.into(),
                    token_in: tin,
                    token_out: tout,
                    conversion: true,
                    leaves_standing_position: false,
                    resources: vec![ik.into()],
                    conflict_resources: vec![ik.into()],
                    depth_score: depth_for(30),
                });
            }
            // Distinct public 2-hop unwinds including 0x11b8 (Blockzen's 6th unwind!)
            let pubs = [
                ("tri2", "1:0xpub_tri2"),
                ("b5af", "1:0xpub_v4_b5af"),
                ("cb81", "1:0xpub_v4_cb81"),
                ("ba9a", "1:0xpub_ba9a"),
                ("d756", "1:0xpub_d756"),
                ("7516", "1:0xpub_7516"),
                ("9255", "1:0xpub_9255"),
                ("67d1", "1:0xpub_67d1"),
                ("11b8", "1:0xpub_11b8"),
                ("5506", "1:0xpub_5506"),
                ("414e", "1:0xpub_414e"),
                ("b40e", "1:0xpub_b40e"),
                ("c080", "1:0xpub_c080"),
                ("6fcb", "1:0xpub_6fcb"),
            ];
            for (i, &(tag, ik)) in pubs.iter().enumerate() {
                recs.push(EdgeTopologyRecord {
                    edge_id: format!("e_p_{tag}"),
                    instance_key: ik.into(),
                    token_in: usdt,
                    token_out: weth,
                    conversion: true,
                    leaves_standing_position: false,
                    resources: vec![ik.into()],
                    conflict_resources: vec![ik.into()],
                    depth_score: depth_for(50 + i),
                });
            }
            for i in 0..8usize {
                let ik = format!("1:0xmaker_3h_{i:02}");
                recs.push(EdgeTopologyRecord {
                    edge_id: format!("e_m3_{i}"),
                    instance_key: ik.clone(),
                    token_in: weth,
                    token_out: usdt,
                    conversion: true,
                    leaves_standing_position: false,
                    resources: vec![ik.clone()],
                    conflict_resources: vec![ik],
                    depth_score: depth_for(80 + i),
                });
            }
            recs
        };

        let mut cycles = Vec::new();
        let mut slot = 0u32;
        // 16 crowded 3-hop cycles on 2 pairs -> capped to 4; plus 3 diverse 3-hops -> 7 h3 seats
        for i in 0..8usize {
            let num = 100_178u32 - (i as u32) * 2;
            cycles.push(UnifiedEnumCycle {
                edge_slots: vec![slot, slot + 1, slot + 2],
                edge_ids: vec![format!("e_m3_{i}"), "e_3h_23".into(), "e_3h_fb".into()],
                hops: 3,
                spread_num: BigUint::from(num),
                spread_den: BigUint::from(100_000u32),
                spread_bps: (num - 100_000) as f64 / 10.0,
            });
            slot += 3;
            let num2 = 100_169u32 - (i as u32) * 2;
            cycles.push(UnifiedEnumCycle {
                edge_slots: vec![slot, slot + 1, slot + 2],
                edge_ids: vec![format!("e_m3_{i}"), "e_3h_ef".into(), "e_3h_fb".into()],
                hops: 3,
                spread_num: BigUint::from(num2),
                spread_den: BigUint::from(100_000u32),
                spread_bps: (num2 - 100_000) as f64 / 10.0,
            });
            slot += 3;
        }
        for (m_e, mid_e, sp_num) in [
            ("e_m_bz", "e_3h_3eb3", 100_048u32),
            ("e_m_ez", "e_3h_3eb3", 100_042u32),
            ("e_m_ez", "e_3h_128e", 100_041u32),
        ] {
            cycles.push(UnifiedEnumCycle {
                edge_slots: vec![slot, slot + 1, slot + 2],
                edge_ids: vec![m_e.into(), mid_e.into(), "e_3h_tri2_mid".into()],
                hops: 3,
                spread_num: BigUint::from(sp_num),
                spread_den: BigUint::from(100_000u32),
                spread_bps: (sp_num - 100_000) as f64 / 10.0,
            });
            slot += 3;
        }
        let h2_specs: Vec<(&str, &str, u32)> = vec![
            ("e_m_bz", "e_p_tri2", 100_480),
            ("e_m_bz", "e_p_b5af", 100_475),
            ("e_m_bz", "e_p_cb81", 100_470),
            ("e_m_ez", "e_p_tri2", 100_421),
            ("e_m_ez", "e_p_b5af", 100_416),
            ("e_m_ez", "e_p_cb81", 100_411),
            ("e_m_go", "e_p_tri2", 100_359),
            ("e_m_go", "e_p_b5af", 100_354),
            ("e_m_go", "e_p_cb81", 100_349),
            ("e_m_wb", "e_p_tri2", 100_314),
            ("e_m_bb", "e_p_tri2", 100_312),
            ("e_m_wb", "e_p_b5af", 100_309),
            ("e_m_bb", "e_p_b5af", 100_307),
            ("e_m_c6", "e_p_tri2", 100_304),
            ("e_m_wb", "e_p_cb81", 100_303),
            ("e_m_bb", "e_p_cb81", 100_302),
            ("e_m_c6", "e_p_b5af", 100_299),
            ("e_m_c6", "e_p_cb81", 100_294),
            ("e_m_bz", "e_p_ba9a", 100_291),
            ("e_m_go", "e_p_d756", 100_272),
            ("e_m_go", "e_p_7516", 100_271),
            ("e_m_bz", "e_p_9255", 100_266),
            ("e_m_ez", "e_p_67d1", 100_254),
            ("e_m_bz", "e_p_11b8", 100_246), // 6th Blockzen unwind!
            ("e_m_go", "e_p_5506", 100_243),
            ("e_m_bz", "e_p_414e", 100_241),
            ("e_m_ez", "e_p_ba9a", 100_232),
            ("e_m_fe", "e_p_67d1", 100_227),
            ("e_m_fe", "e_p_b40e", 100_180),
            ("e_m_fe", "e_p_c080", 100_179),
            ("e_m_fe", "e_p_6fcb", 100_178),
            ("e_m_97", "e_p_67d1", 100_177),
        ];
        for &(m_e, p_e, num) in &h2_specs {
            cycles.push(UnifiedEnumCycle {
                edge_slots: vec![slot, slot + 1],
                edge_ids: vec![m_e.into(), p_e.into()],
                hops: 2,
                spread_num: BigUint::from(num),
                spread_den: BigUint::from(1_000_000u32),
                spread_bps: (num - 100_000) as f64 / 100.0,
            });
            slot += 2;
        }
        let target_bz_11b8 = vec!["e_m_bz".to_string(), "e_p_11b8".to_string()];

        let idx_clean = EdgeTopologyIndex::from_records(build_records(false));
        let idx_extreme = EdgeTopologyIndex::from_records(build_records(true));
        let empty_marks = BTreeMap::new();
        let mut huge_marks = BTreeMap::new();
        huge_marks.insert(weth, TokenMarkRate::one());
        huge_marks.insert(
            usdt,
            TokenMarkRate::from_u128(1_000_000_000, 1).expect("rate"),
        );
        let quotes: HashMap<String, (U256, U256)> = HashMap::from([(
            "e_m_bz".into(),
            (U256::from(1_000u64), U256::from(1_000u64)),
        )]);

        let req_clean = UnifiedSeatSelectionRequest {
            cycles: &cycles,
            index: &idx_clean,
            active_quotes: &quotes,
            base_quotes: &HashMap::new(),
            token_marks: &empty_marks,
            extra_marks: &empty_marks,
            weth_address: weth,
            disabled_edge_ids: &BTreeSet::new(),
            rejected_pool_instance_keys: &HashSet::new(),
            touched_instance_keys: &HashSet::new(),
            incumbent_route_edge_ids: None,
            max_cycles: DEFAULT_UNIFIED_MAX_SEATS,
            distinct_scan_cap: DEFAULT_UNIFIED_SCAN_CAP,
            multi_cycle_packing_enabled: true,
            requested_fine_top_k: None,
            use_two_sided_capacity: false,
        };
        let req_perturbed = UnifiedSeatSelectionRequest {
            index: &idx_extreme,
            token_marks: &huge_marks,
            extra_marks: &huge_marks,
            use_two_sided_capacity: true,
            ..req_clean
        };

        let res_clean = UnifiedSeatSelector::select(&req_clean);
        let res_perturbed = UnifiedSeatSelector::select(&req_perturbed);
        assert_eq!(res_clean.finalized.selected_seats.len(), 28);
        assert!(
            res_clean.contains_selected_route(&target_bz_11b8),
            "UnifiedSeatSelector::select MUST admit Blockzen + 0x11b8 (6th distinct unwind) into Top-28"
        );
        assert_eq!(res_clean.ranked_candidates, res_perturbed.ranked_candidates);
        assert_eq!(res_clean.finalized, res_perturbed.finalized);
        assert_eq!(res_clean.recorded_facts, res_perturbed.recorded_facts);
    }

    #[test]
    fn r001_v2b_two_hop_cap_keys_by_pool_and_unordered_token_pair_26747468() {
        // Multi-pair PropAMM router (Goliath) shares ONE contract `instance_key` across
        // `WETH/USDT` and `WETH/USDC`. Even when 8 high-spread `WETH/USDT` 2-hop seats saturate
        // Goliath's `WETH/USDT` cap, Goliath's `WETH/USDC` 2-hop cycle (lower spread) MUST be
        // admitted in Pass 1 under its own independent `(pool_key, unordered_token_pair)` counter!
        let weth = Address::repeat_byte(0xc0);
        let usdt = Address::repeat_byte(0xd1);
        let usdc = Address::repeat_byte(0xd2);
        let goliath_key = "1:0xmaker_goliath_router";

        let mut recs = Vec::new();
        recs.push(EdgeTopologyRecord {
            edge_id: "e_gol_usdt".into(),
            instance_key: goliath_key.into(),
            token_in: weth,
            token_out: usdt,
            conversion: true,
            leaves_standing_position: false,
            resources: vec![goliath_key.into()],
            conflict_resources: vec![goliath_key.into()],
            depth_score: None,
        });
        recs.push(EdgeTopologyRecord {
            edge_id: "e_gol_usdc".into(),
            instance_key: goliath_key.into(),
            token_in: weth,
            token_out: usdc,
            conversion: true,
            leaves_standing_position: false,
            resources: vec![goliath_key.into()],
            conflict_resources: vec![goliath_key.into()],
            depth_score: None,
        });
        // 8 distinct public WETH/USDT unwinds + 1 public WETH/USDC unwind
        for i in 0..8usize {
            let pk = format!("1:0xpub_usdt_{i:02}");
            recs.push(EdgeTopologyRecord {
                edge_id: format!("e_pub_usdt_{i}"),
                instance_key: pk.clone(),
                token_in: usdt,
                token_out: weth,
                conversion: true,
                leaves_standing_position: false,
                resources: vec![pk.clone()],
                conflict_resources: vec![pk],
                depth_score: None,
            });
        }
        recs.push(EdgeTopologyRecord {
            edge_id: "e_pub_usdc_target".into(),
            instance_key: "1:0xpub_usdc_target".into(),
            token_in: usdc,
            token_out: weth,
            conversion: true,
            leaves_standing_position: false,
            resources: vec!["1:0xpub_usdc_target".into()],
            conflict_resources: vec!["1:0xpub_usdc_target".into()],
            depth_score: None,
        });
        // 24 unrelated diverse 2-hop cycles on other makers so Pass 1 saturates all 28 seats
        for i in 0..24usize {
            let mk = format!("1:0xother_m_{i:02}");
            let pk = format!("1:0xother_p_{i:02}");
            recs.push(EdgeTopologyRecord {
                edge_id: format!("e_om_{i}"),
                instance_key: mk.clone(),
                token_in: weth,
                token_out: usdt,
                conversion: true,
                leaves_standing_position: false,
                resources: vec![mk.clone()],
                conflict_resources: vec![mk],
                depth_score: None,
            });
            recs.push(EdgeTopologyRecord {
                edge_id: format!("e_op_{i}"),
                instance_key: pk.clone(),
                token_in: usdt,
                token_out: weth,
                conversion: true,
                leaves_standing_position: false,
                resources: vec![pk.clone()],
                conflict_resources: vec![pk],
                depth_score: None,
            });
        }

        let mut cycles = Vec::new();
        let mut slot = 0u32;
        // Top 8 seats: Goliath WETH/USDT (spread 60..53 bps)
        for i in 0..8usize {
            let num = 100_600u32 - (i as u32) * 10;
            cycles.push(UnifiedEnumCycle {
                edge_slots: vec![slot, slot + 1],
                edge_ids: vec!["e_gol_usdt".into(), format!("e_pub_usdt_{i}")],
                hops: 2,
                spread_num: BigUint::from(num),
                spread_den: BigUint::from(100_000u32),
                spread_bps: (num - 100_000) as f64 / 10.0,
            });
            slot += 2;
        }
        // Next 10 seats: other makers (spread 45..36 bps)
        for i in 0..10usize {
            let num = 100_450u32 - (i as u32) * 10;
            cycles.push(UnifiedEnumCycle {
                edge_slots: vec![slot, slot + 1],
                edge_ids: vec![format!("e_om_{i}"), format!("e_op_{i}")],
                hops: 2,
                spread_num: BigUint::from(num),
                spread_den: BigUint::from(100_000u32),
                spread_bps: (num - 100_000) as f64 / 10.0,
            });
            slot += 2;
        }
        // Seat #19: Goliath WETH/USDC (30.0 bps — AFTER 8 Goliath WETH/USDT cycles!)
        let target_usdc = vec!["e_gol_usdc".to_string(), "e_pub_usdc_target".to_string()];
        cycles.push(UnifiedEnumCycle {
            edge_slots: vec![slot, slot + 1],
            edge_ids: target_usdc.clone(),
            hops: 2,
            spread_num: BigUint::from(100_300u32),
            spread_den: BigUint::from(100_000u32),
            spread_bps: 30.0,
        });
        slot += 2;
        // Remaining 14 seats: other makers (spread 25..12 bps) filling all 28 seats in Pass 1
        for i in 10..24usize {
            let num = 100_250u32 - ((i - 10) as u32) * 10;
            cycles.push(UnifiedEnumCycle {
                edge_slots: vec![slot, slot + 1],
                edge_ids: vec![format!("e_om_{i}"), format!("e_op_{i}")],
                hops: 2,
                spread_num: BigUint::from(num),
                spread_den: BigUint::from(100_000u32),
                spread_bps: (num - 100_000) as f64 / 10.0,
            });
            slot += 2;
        }

        let idx = EdgeTopologyIndex::from_records(recs);
        let empty_marks = BTreeMap::new();
        let req = UnifiedSeatSelectionRequest {
            cycles: &cycles,
            index: &idx,
            active_quotes: &HashMap::new(),
            base_quotes: &HashMap::new(),
            token_marks: &empty_marks,
            extra_marks: &empty_marks,
            weth_address: weth,
            disabled_edge_ids: &BTreeSet::new(),
            rejected_pool_instance_keys: &HashSet::new(),
            touched_instance_keys: &HashSet::new(),
            incumbent_route_edge_ids: None,
            max_cycles: DEFAULT_UNIFIED_MAX_SEATS,
            distinct_scan_cap: DEFAULT_UNIFIED_SCAN_CAP,
            multi_cycle_packing_enabled: true,
            requested_fine_top_k: None,
            use_two_sided_capacity: false,
        };
        let res = UnifiedSeatSelector::select(&req);
        assert_eq!(res.finalized.selected_seats.len(), 28);
        assert!(
            res.contains_selected_route(&target_usdc),
            "Goliath WETH/USDC MUST NOT be starved by Goliath WETH/USDT saturating the per-pool 2-hop cap!"
        );
        let gol_usdt_count = res
            .finalized
            .selected_seats
            .iter()
            .filter(|s| s.edge_ids.iter().any(|e| e == "e_gol_usdt"))
            .count();
        assert_eq!(
            gol_usdt_count, MAX_2HOP_NOVEL_UNWIND_SEATS_PER_POOL,
            "Goliath WETH/USDT itself must remain strictly capped at MAX_2HOP_NOVEL_UNWIND_SEATS_PER_POOL (6)"
        );
    }
}
