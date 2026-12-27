//! Unified Lossless 2–6 Hop Enumeration Table, Kernel & 28-Seat Selector (`mev-graph-enum::unified`).
//!
//! Unifies `closure.rs` and `joint_dfs.rs` into ONE high-speed lossless engine shared by
//! BlockScan, State-Stream, and Backrun:
//! - [`UnifiedEnumTable`]: startup-once immutable `Arc<CompiledStaticGraph>` (`Arc<StaticTopology>`)
//!   + lock-free `ArcSwap<FrozenClosureTable>` + direct zero-copy `FrameOverlayLayer`
//!   + R-13 clean `effective_disabled` + R-22 `BULK_POOL` read-lock atomic bound refresh;
//! - [`UnifiedEnumKernel`]: unified 2–6 hop lossless B&B for BOTH `OverlayAnchored` (State-Stream /
//!   Backrun) and `BlockScan` modes, absorbing `PrefixBounds` dual-bound prefix pruning, direct
//!   final-hop closure pruning (`final_hop_unclosed_pruned`), per-thread reusable
//!   [`UnifiedWorkerState`], R-21 `< 1 ms` `cancel_flag` abort, R-02 `OwnedSparse` long-tail
//!   coverage, R-04 4-hop ERC-4626 `allow_protocol_repeats`, and ADR-008 injected `RuntimeClock`;
//! - [`UnifiedSeatSelector`]: 28-seat R3a selection under `D1-F` pure-spread ranking + pure
//!   short-hop floors + post-dedup Seat #1 incumbent preservation (ZERO capacity/depth ranking).

#![forbid(unsafe_code)]

pub mod kernel;
pub mod seeds;
pub mod selector;
pub mod table;
pub mod workspace;

pub use kernel::{
    UnifiedEnumCycle, UnifiedEnumKernel, UnifiedEnumMode, UnifiedEnumQuery, UnifiedEnumResult,
};
pub use seeds::{
    ColdBlockScanPairCursor, OrderedSignalPairSeed, OverlayAnchorSeedPlan, SeedDecisionOutcome,
    SeedDecisionSummary, SpanSignalPairSeed, UnifiedSeedPlan, UnifiedSeedPlanner,
};
pub use selector::{
    estimate_cycle_two_sided_capacity_weth, UnifiedSeatSelectionRequest,
    UnifiedSeatSelectionResult, UnifiedSeatSelector, DEFAULT_UNIFIED_MAX_HOPS,
    DEFAULT_UNIFIED_MAX_SEATS, DEFAULT_UNIFIED_RAW_SEARCH_CAP, DEFAULT_UNIFIED_SCAN_CAP,
};
pub use table::{
    AdmittedOverlayEdge, CompiledStaticGraph, FrameOverlayInput, FrameOverlayLayer,
    UnifiedEdgeSpec, UnifiedEnumTable, UnifiedTableBuildInput, UnifiedTableDynamicInput,
};
pub use workspace::{PrefixBounds, PrefixCheckOutcome, UnifiedWorkerState};

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Barrier};
    use std::thread;
    use std::time::Instant;

    use alloy_primitives::{address, Address, B256, U256};
    use mev_contracts::clock::VirtualClock;
    use mev_contracts::recording_facts::RecordedEnumTableStatus;
    use mev_contracts::snapshot::{
        BlockSnapshot, EdgeQuoteEntry, QuoteOverlay, StaticEdgeRecord, StaticTopology,
    };
    use num_bigint::BigUint;

    use super::*;
    use crate::closure::canonical_cycle_route_key;
    use crate::econ_rules::{EdgeQuote, TokenMarkRate};

    const WETH: Address = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");
    const USDC: Address = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
    const USDT: Address = address!("dac17f958d2ee523a2206206994597c13d831ec7");
    const DAI: Address = address!("6b175474e89094c44da98b954eedeac495271d0f");
    const SUSDE: Address = address!("9d39a5de30e57443bff2a8307a4256c8797a3497");
    const USDE: Address = address!("4c9edd5852cd905f086c759e8383e09bff1e68b3");
    const LONG_TAIL: Address = address!("0000000000000000000000000000000000009999");
    const POOL_U1: Address = address!("88e6a0c2ddd26feeb64f039a2c41296fcb3f5640");

    fn addr(b: u8) -> Address {
        Address::repeat_byte(b)
    }

    #[allow(clippy::too_many_arguments)]
    fn mk_spec(
        edge_id: &str,
        pool: Address,
        instance_key: &str,
        token_in: Address,
        token_out: Address,
        is_protocol: bool,
        is_standby: bool,
        depth_score: Option<f64>,
    ) -> UnifiedEdgeSpec {
        UnifiedEdgeSpec {
            edge_id: edge_id.into(),
            pool_address: pool,
            instance_key: instance_key.into(),
            token_in,
            token_out,
            state_resource_key: instance_key.into(),
            resources: vec![instance_key.into()],
            conflict_resources: vec![instance_key.into()],
            is_protocol,
            is_standby,
            conversion: true,
            leaves_standing_position: false,
            depth_score,
        }
    }

    #[test]
    fn r28_unified_table_from_block_snapshot_reuses_static_topology_zero_copy() {
        let topo = StaticTopology::build(
            1,
            "fp-unified",
            B256::repeat_byte(0x11),
            vec![
                StaticEdgeRecord {
                    edge_id: "e-weth-usdc".into(),
                    pool_address: POOL_U1,
                    instance_key: "pool-u1".into(),
                    token_in: WETH,
                    token_out: USDC,
                    state_resource_key: "pool-u1".into(),
                    conflict_resources: vec!["pool-u1".into()],
                    is_standby: false,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".into(),
                    protocol_action: None,
                    edge_kind: "swap".into(),
                },
                StaticEdgeRecord {
                    edge_id: "e-usdc-weth".into(),
                    pool_address: addr(0x22),
                    instance_key: "pool-22".into(),
                    token_in: USDC,
                    token_out: WETH,
                    state_resource_key: "pool-22".into(),
                    conflict_resources: vec!["pool-22".into()],
                    is_standby: false,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".into(),
                    protocol_action: None,
                    edge_kind: "swap".into(),
                },
            ],
        );
        let mut qo = QuoteOverlay {
            block_number: 26_708_700,
            block_hash: B256::repeat_byte(0xab),
            ..QuoteOverlay::default()
        };
        qo.quotes.insert(
            "e-weth-usdc".into(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(1_000_000u64),
                amount_out_raw: U256::from(1_050_000u64),
            },
        );
        qo.quotes.insert(
            "e-usdc-weth".into(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(1_000_000u64),
                amount_out_raw: U256::from(1_000_000u64),
            },
        );
        qo.token_to_weth_ratios.insert(USDC, TokenMarkRate::one());
        let snap = BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_708_700,
            block_hash: B256::repeat_byte(0xab),
            parent_hash: B256::repeat_byte(0xaa),
            timestamp_sec: 1_798_000_000,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_500_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(qo),
        };
        let table = UnifiedEnumTable::from_block_snapshot(&snap, WETH, true).expect("build table");
        assert!(Arc::ptr_eq(
            &snap.static_topology,
            table.static_topology().expect("has static topology")
        ));
        assert_eq!(table.edge_count(), 2);
    }

    #[test]
    fn r13_stage3_effective_disabled_active_passive_conflict_and_bloom_overrides() {
        let mut base_quotes = HashMap::new();
        // Healthy public pool POOL_U1
        base_quotes.insert(
            "pool-u1-a".into(),
            (U256::from(1_000_000u64), U256::from(1_000_000u64)),
        );
        // Active PropAMM pool (stale base quote 1_000_000 -> 900_000, overridden by fresh R2 1_000_000 -> 1_100_000!)
        base_quotes.insert(
            "prop-active".into(),
            (U256::from(1_000_000u64), U256::from(900_000u64)),
        );
        // Passive sibling sharing physical resource with `prop-active` -> must be DroppedConflictActive!
        base_quotes.insert(
            "prop-passive-conflict".into(),
            (U256::from(1_000_000u64), U256::from(1_200_000u64)),
        );
        // Withdrawn edge, suppressed_ever_priced_diff edge, self_heal_disabled edge, standby_only edge
        base_quotes.insert(
            "edge-withdrawn".into(),
            (U256::from(1_000_000u64), U256::from(2_000_000u64)),
        );
        base_quotes.insert(
            "edge-suppressed-diff".into(),
            (U256::from(1_000_000u64), U256::from(2_000_000u64)),
        );
        base_quotes.insert(
            "edge-self-heal-disabled".into(),
            (U256::from(1_000_000u64), U256::from(2_000_000u64)),
        );
        base_quotes.insert(
            "edge-standby-only".into(),
            (U256::from(1_000_000u64), U256::from(2_000_000u64)),
        );
        base_quotes.insert(
            "edge-passive-clean".into(),
            (U256::from(1_000_000u64), U256::from(1_020_000u64)),
        );

        let mut marks = BTreeMap::new();
        marks.insert(WETH, TokenMarkRate::one());
        marks.insert(USDC, TokenMarkRate::one());
        marks.insert(USDT, TokenMarkRate::one());

        let mut standby = BTreeSet::new();
        standby.insert("edge-standby-only".to_string());

        let table = UnifiedEnumTable::build(UnifiedTableBuildInput {
            static_topology: None,
            edges: vec![
                mk_spec("pool-u1-a", POOL_U1, "pool-u1", WETH, USDC, false, false, Some(1000.0)),
                mk_spec("prop-active", addr(0x31), "prop-31", USDC, WETH, false, false, Some(500.0)),
                mk_spec(
                    "prop-passive-conflict",
                    addr(0x31),
                    "prop-31",
                    USDC,
                    WETH,
                    false,
                    false,
                    Some(500.0),
                ),
                mk_spec("edge-withdrawn", addr(0x32), "pool-32", USDC, WETH, false, false, None),
                mk_spec(
                    "edge-suppressed-diff",
                    addr(0x33),
                    "pool-33",
                    USDC,
                    WETH,
                    false,
                    false,
                    None,
                ),
                mk_spec(
                    "edge-self-heal-disabled",
                    addr(0x34),
                    "pool-34",
                    USDC,
                    WETH,
                    false,
                    false,
                    None,
                ),
                mk_spec(
                    "edge-standby-only",
                    addr(0x35),
                    "pool-35",
                    USDC,
                    WETH,
                    false,
                    true,
                    None,
                ),
                mk_spec(
                    "edge-passive-clean",
                    addr(0x36),
                    "pool-36",
                    WETH,
                    USDT,
                    false,
                    false,
                    Some(200.0),
                ),
            ],
            base_quotes,
            token_marks: marks,
            base_disabled_edge_ids: BTreeSet::new(),
            standby_edge_ids: standby,
            public_quote_edge_ids: BTreeSet::from(["pool-u1-a".to_string()]),
            weth_address: WETH,
            hop_tokens_per_step: 0,
            allow_protocol_repeats: true,
            initial_hub_tokens: vec![WETH, USDC],
        })
        .expect("build table");

        let mut withdrawn = BTreeSet::new();
        withdrawn.insert("edge-withdrawn".to_string());
        let mut suppressed = BTreeSet::new();
        suppressed.insert("edge-suppressed-diff".to_string());
        let mut sh_disabled = BTreeSet::new();
        sh_disabled.insert("edge-self-heal-disabled".to_string());

        let ov = table
            .build_frame_overlay(&FrameOverlayInput {
                active_quotes: vec![
                    EdgeQuote::new(
                        "prop-active",
                        U256::from(1_000_000u64),
                        U256::from(1_100_000u64),
                    ),
                    // Even if withdrawn edge accidentally carries a quote, it MUST be blocked!
                    EdgeQuote::new(
                        "edge-withdrawn",
                        U256::from(1_000_000u64),
                        U256::from(2_000_000u64),
                    ),
                ],
                passive_quotes: vec![
                    EdgeQuote::new(
                        "prop-passive-conflict",
                        U256::from(1_000_000u64),
                        U256::from(1_200_000u64),
                    ),
                    EdgeQuote::new(
                        "edge-passive-clean",
                        U256::from(1_000_000u64),
                        U256::from(1_030_000u64),
                    ),
                ],
                withdrawn_edge_ids: withdrawn,
                suppressed_ever_priced_diff_edge_ids: suppressed,
                self_heal_disabled_edge_ids: sh_disabled,
                raw_disabled_edge_ids: BTreeSet::new(),
                include_execution_resources: false,
            })
            .expect("build overlay");

        // 1. Fresh R2 active quote admitted with exact 0-wei amounts & improved=true (never overwritten by stale base!)
        let adm = ov.admitted_edge("prop-active").expect("prop-active admitted");
        assert_eq!(adm.amount_in, U256::from(1_000_000u64));
        assert_eq!(adm.amount_out, U256::from(1_100_000u64));
        assert!(adm.improved);

        // 2. All 4 dirty classes strictly blocked; healthy POOL_U1 NEVER blocked!
        assert!(ov.is_blocked("edge-withdrawn"));
        assert!(ov.is_blocked("edge-suppressed-diff"));
        assert!(ov.is_blocked("edge-self-heal-disabled"));
        assert!(ov.is_blocked("edge-standby-only"));
        assert!(!ov.is_blocked("pool-u1-a"));

        // 3. Passive conflict edge dropped as DroppedConflictActive, clean passive admitted
        assert!(ov.admitted_edge("prop-passive-conflict").is_none());
        assert!(ov.enum_table_facts.iter().any(|f| {
            f.edge_id == "prop-passive-conflict"
                && f.status == RecordedEnumTableStatus::DroppedConflictActive
        }));
        let clean_p = ov
            .admitted_edge("edge-passive-clean")
            .expect("clean passive admitted");
        assert_eq!(clean_p.amount_out, U256::from(1_030_000u64));

        // 4. Real admitted_edges / disabled_slots overlay state verified for USDC outgoing!
        let usdc_id = table.token_id(&USDC).expect("usdc id");
        let prop_slot = table.edge_slot("prop-active").expect("prop slot");
        let withdrawn_slot = table.edge_slot("edge-withdrawn").expect("w slot");
        assert!(ov.admitted_edges.iter().any(|e| e.slot == prop_slot));
        assert!(ov.disabled_slots.contains(&withdrawn_slot));
        let eff_usdc_out = table.effective_adj_edge_ids(false, usdc_id, Some(&ov));
        assert!(eff_usdc_out.contains(&prop_slot));
        assert!(!eff_usdc_out.contains(&withdrawn_slot));

        // 5. Enumerate with overlay -> discovers [pool-u1-a, prop-active] and ZERO dirty cycles!
        let weth_id = table.token_id(&WETH).expect("weth id");
        let clock = VirtualClock::new(1_700_000_000_000);
        let res = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::OverlayAnchored {
                    overlay: &ov,
                    require_overlay_edge: true,
                    required_role_mask: 1,
                },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 4,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: true,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(112),
                threads: 2,
                memory_limit_bytes: 128.0 * 1024.0 * 1024.0,
                deadline_at_ms: 1_700_000_005_000.0,
                cancel_flag: None,
                clock: Some(&clock),
            },
        )
        .expect("enum");
        assert_eq!(res.cycles.len(), 1);
        assert_eq!(
            canonical_cycle_route_key(&res.cycles[0].edge_ids),
            canonical_cycle_route_key(&["pool-u1-a".into(), "prop-active".into()])
        );

        // ADR-008: Advance VirtualClock past deadline -> deterministic deadline hit!
        clock.advance_ms(10_000);
        let expired = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::OverlayAnchored {
                    overlay: &ov,
                    require_overlay_edge: true,
                    required_role_mask: 1,
                },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 4,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: true,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(112),
                threads: 1,
                memory_limit_bytes: 128.0 * 1024.0 * 1024.0,
                deadline_at_ms: 1_700_000_005_000.0,
                cancel_flag: None,
                clock: Some(&clock),
            },
        )
        .expect("expired query");
        assert!(expired.stats.deadline_hit);
        assert!(expired.cycles.is_empty());
    }

    #[test]
    fn r04_r02_erc4626_protocol_repeat_and_long_tail_owned_sparse_unified() {
        // 4-hop ERC-4626 protocol repeat: WETH -> USDE (p1) -> sUSDe (proto p2) -> USDE (proto p3) -> WETH (p4)
        // Plus a 3-hop long-tail token cycle NOT in `initial_hub_tokens` (proving R-02 OwnedSparse!).
        let mut base_quotes = HashMap::new();
        base_quotes.insert("e1".into(), (U256::from(1_000u64), U256::from(1_020u64)));
        base_quotes.insert("e2".into(), (U256::from(1_000u64), U256::from(1_020u64)));
        base_quotes.insert("e3".into(), (U256::from(1_000u64), U256::from(1_020u64)));
        base_quotes.insert("e4".into(), (U256::from(1_000u64), U256::from(1_020u64)));
        base_quotes.insert("lt1".into(), (U256::from(1_000u64), U256::from(1_030u64)));
        base_quotes.insert("lt2".into(), (U256::from(1_000u64), U256::from(1_030u64)));
        base_quotes.insert("lt3".into(), (U256::from(1_000u64), U256::from(1_030u64)));

        let mut marks = BTreeMap::new();
        for t in [WETH, USDE, SUSDE, LONG_TAIL, DAI] {
            marks.insert(t, TokenMarkRate::one());
        }

        let table = UnifiedEnumTable::build(UnifiedTableBuildInput {
            static_topology: None,
            edges: vec![
                mk_spec("e1", addr(0x11), "p1", WETH, USDE, false, false, None),
                mk_spec("e2", addr(0x12), "p2", USDE, SUSDE, true, false, None),
                mk_spec("e3", addr(0x13), "p3", SUSDE, USDE, true, false, None),
                mk_spec("e4", addr(0x14), "p4", USDE, WETH, false, false, None),
                mk_spec("lt1", addr(0x21), "pl1", WETH, LONG_TAIL, false, false, None),
                mk_spec("lt2", addr(0x22), "pl2", LONG_TAIL, DAI, false, false, None),
                mk_spec("lt3", addr(0x23), "pl3", DAI, WETH, false, false, None),
            ],
            base_quotes,
            token_marks: marks,
            base_disabled_edge_ids: BTreeSet::new(),
            standby_edge_ids: BTreeSet::new(),
            public_quote_edge_ids: BTreeSet::new(),
            weth_address: WETH,
            hop_tokens_per_step: 0,
            allow_protocol_repeats: true,
            initial_hub_tokens: vec![WETH], // LONG_TAIL & DAI intentionally NOT in initial hubs!
        })
        .expect("build");

        let weth_id = table.token_id(&WETH).expect("weth");
        let ov = table
            .build_frame_overlay(&FrameOverlayInput {
                active_quotes: vec![
                    EdgeQuote::new("e1", U256::from(1_000u64), U256::from(1_050u64)),
                    EdgeQuote::new("lt1", U256::from(1_000u64), U256::from(1_050u64)),
                ],
                ..Default::default()
            })
            .expect("ov");

        let closure_ptr_before = Arc::as_ptr(&table.load_closure().expect("closure"));
        let res = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::OverlayAnchored {
                    overlay: &ov,
                    require_overlay_edge: true,
                    required_role_mask: 1,
                },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 4,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: true,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(112),
                threads: 2,
                memory_limit_bytes: 128.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("enum");
        let closure_ptr_after = Arc::as_ptr(&table.load_closure().expect("closure"));
        // R-02: Zero `covers_all_hubs` rebuild for long-tail token!
        assert_eq!(closure_ptr_before, closure_ptr_after);

        let keys: HashSet<String> = res
            .cycles
            .iter()
            .map(|c| canonical_cycle_route_key(&c.edge_ids))
            .collect();
        assert!(
            keys.contains(&canonical_cycle_route_key(&[
                "e1".into(),
                "e2".into(),
                "e3".into(),
                "e4".into()
            ])),
            "R-04: 4-hop ERC-4626 protocol repeat must be recalled"
        );
        assert!(
            keys.contains(&canonical_cycle_route_key(&[
                "lt1".into(),
                "lt2".into(),
                "lt3".into()
            ])),
            "R-02: long-tail non-hub cycle must be recalled via lossless OwnedSparse"
        );

        // Also verify BlockScan mode recalls BOTH routes on the exact same unified table!
        let bs = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 4,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: true,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: None,
                threads: 2,
                memory_limit_bytes: 128.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("blockscan");
        let bs_keys: HashSet<String> = bs
            .cycles
            .iter()
            .map(|c| canonical_cycle_route_key(&c.edge_ids))
            .collect();
        assert!(bs_keys.contains(&canonical_cycle_route_key(&[
            "e1".into(),
            "e2".into(),
            "e3".into(),
            "e4".into()
        ])));
        assert!(bs_keys.contains(&canonical_cycle_route_key(&[
            "lt1".into(),
            "lt2".into(),
            "lt3".into()
        ])));
    }

    #[test]
    fn d1_f_pure_spread_selector_ignores_capacity_and_pins_incumbent() {
        let mut base_quotes = HashMap::new();
        // Cycle A: 1 WETH <-> 1.005 WETH-equiv, depth 5000
        base_quotes.insert(
            "deep-1".into(),
            (
                U256::from(1_000_000_000_000_000_000u128),
                U256::from(1_005_000_000_000_000_000u128),
            ),
        );
        base_quotes.insert(
            "deep-2".into(),
            (
                U256::from(1_000_000_000_000_000_000u128),
                U256::from(1_005_000_000_000_000_000u128),
            ),
        );
        // Cycle B: arbitrary tiny/huge raw quote amounts
        base_quotes.insert(
            "zombie-out-1".into(),
            (U256::from(1_000_000_000_000_000_000u128), U256::from(100u64)),
        );
        base_quotes.insert(
            "zombie-out-2".into(),
            (
                U256::from(1_000_000_000_000_000_000u128),
                U256::from(2_000_000_000_000_000_000u128),
            ),
        );

        let mut marks = BTreeMap::new();
        marks.insert(WETH, TokenMarkRate::one());
        marks.insert(USDC, TokenMarkRate::one());

        let table = UnifiedEnumTable::build(UnifiedTableBuildInput {
            static_topology: None,
            edges: vec![
                mk_spec("deep-1", addr(0x41), "p-deep-1", WETH, USDC, false, false, Some(5000.0)),
                mk_spec("deep-2", addr(0x42), "p-deep-2", USDC, WETH, false, false, Some(5000.0)),
                mk_spec(
                    "zombie-out-1",
                    addr(0x43),
                    "p-zomb-1",
                    WETH,
                    USDC,
                    false,
                    false,
                    Some(5000.0),
                ),
                mk_spec(
                    "zombie-out-2",
                    addr(0x44),
                    "p-zomb-2",
                    USDC,
                    WETH,
                    false,
                    false,
                    Some(5000.0),
                ),
            ],
            base_quotes,
            token_marks: marks,
            base_disabled_edge_ids: BTreeSet::new(),
            standby_edge_ids: BTreeSet::new(),
            public_quote_edge_ids: BTreeSet::new(),
            weth_address: WETH,
            hop_tokens_per_step: 0,
            allow_protocol_repeats: false,
            initial_hub_tokens: vec![WETH],
        })
        .expect("build");

        // D1-F: retired capacity helper unconditionally returns 0.
        assert_eq!(
            estimate_cycle_two_sided_capacity_weth(
                &["deep-1".into(), "deep-2".into()],
                table.topology_index(),
                &HashMap::new(),
                table.base_quotes(),
                table.base_marks(),
                WETH,
            ),
            BigUint::from(0u32)
        );

        // Verify Seat #1 incumbent synthesis & pinning when incumbent is absent from enumerated list
        let fake_cycles = vec![UnifiedEnumCycle {
            edge_slots: vec![2, 3],
            edge_ids: vec!["zombie-out-1".into(), "zombie-out-2".into()],
            hops: 2,
            spread_num: BigUint::from(200u32),
            spread_den: BigUint::from(100u32),
            spread_bps: 10_000.0,
        }];
        let inc = vec!["deep-1".to_string(), "deep-2".to_string()];
        let sel = UnifiedSeatSelector::select(&UnifiedSeatSelectionRequest {
            cycles: &fake_cycles,
            index: table.topology_index(),
            active_quotes: &HashMap::new(),
            base_quotes: table.base_quotes(),
            token_marks: table.base_marks(),
            extra_marks: &BTreeMap::new(),
            weth_address: WETH,
            disabled_edge_ids: &BTreeSet::new(),
            rejected_pool_instance_keys: &HashSet::new(),
            touched_instance_keys: &HashSet::new(),
            incumbent_route_edge_ids: Some(&inc),
            max_cycles: 28,
            distinct_scan_cap: 112,
            multi_cycle_packing_enabled: true,
            requested_fine_top_k: Some(3),
            use_two_sided_capacity: false,
        });
        assert_eq!(sel.finalized.fine_top_k, 28);
        assert_eq!(sel.finalized.incumbent_seat_index, Some(0));
        assert!(sel.contains_selected_route(&inc));
    }

    #[test]
    fn r21_r22_cancel_flag_sub_1ms_and_concurrent_read_lock_bound_refresh() {
        // Dense 40-token graph with a stale 8x poisoned base edge plus concurrent readers.
        let mut edges = Vec::new();
        let mut base_quotes = HashMap::new();
        let mut marks = BTreeMap::new();
        let tokens: Vec<Address> = (0u8..40)
            .map(|i| {
                if i == 0 {
                    WETH
                } else {
                    Address::from_slice(&[
                        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xaa, i,
                    ])
                }
            })
            .collect();
        for &t in &tokens {
            marks.insert(t, TokenMarkRate::one());
        }
        let mut eid_seq = 0u32;
        for i in 0..tokens.len() {
            for j in 0..tokens.len() {
                if i == j {
                    continue;
                }
                eid_seq += 1;
                let eid = format!("e-{i}-{j}");
                let pool = Address::from_slice(&[
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    (eid_seq >> 24) as u8,
                    (eid_seq >> 16) as u8,
                    (eid_seq >> 8) as u8,
                    eid_seq as u8,
                ]);
                edges.push(mk_spec(
                    &eid,
                    pool,
                    &format!("p-{i}-{j}"),
                    tokens[i],
                    tokens[j],
                    false,
                    false,
                    Some(100.0),
                ));
                let out_amt = if i == 1 && j == 2 {
                    // Stale 8x poisoned high-spread base edge!
                    U256::from(8_000_000u64)
                } else if (i == 0 && j == 3) || (i == 3 && j == 0) {
                    U256::from(1_030_000u64)
                } else {
                    U256::from(998_000u64)
                };
                base_quotes.insert(eid, (U256::from(1_000_000u64), out_amt));
            }
        }

        let table = Arc::new(
            UnifiedEnumTable::build(UnifiedTableBuildInput {
                static_topology: None,
                edges,
                base_quotes,
                token_marks: marks,
                base_disabled_edge_ids: BTreeSet::new(),
                standby_edge_ids: BTreeSet::new(),
                public_quote_edge_ids: BTreeSet::new(),
                weth_address: WETH,
                hop_tokens_per_step: 0,
                allow_protocol_repeats: false,
                initial_hub_tokens: vec![WETH],
            })
            .expect("build"),
        );

        // R-21: Pre-set cancel_flag aborts in < 1 ms on BOTH OverlayAnchored and BlockScan!
        let cancel = AtomicBool::new(true);
        let ov = table
            .build_frame_overlay(&FrameOverlayInput {
                active_quotes: vec![EdgeQuote::new(
                    "e-0-3",
                    U256::from(1_000_000u64),
                    U256::from(1_040_000u64),
                )],
                ..Default::default()
            })
            .expect("ov");
        let weth_id = table.token_id(&WETH).expect("weth");

        let t0 = Instant::now();
        let cancelled_ov = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::OverlayAnchored {
                    overlay: &ov,
                    require_overlay_edge: true,
                    required_role_mask: 1,
                },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 6,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(112),
                threads: 2,
                memory_limit_bytes: 128.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: Some(&cancel),
                clock: None,
            },
        )
        .expect("cancelled overlay");
        assert!(cancelled_ov.cancelled);
        assert!(t0.elapsed().as_secs_f64() * 1000.0 < 1.0);

        let t1 = Instant::now();
        let cancelled_bs = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 6,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(112),
                threads: 2,
                memory_limit_bytes: 128.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: Some(&cancel),
                clock: None,
            },
        )
        .expect("cancelled blockscan");
        assert!(cancelled_bs.cancelled);
        assert!(t1.elapsed().as_secs_f64() * 1000.0 < 1.0);

        // R-22: Concurrent read-lock BULK_POOL bound refresh while hot readers actively query!
        let ptr_before = Arc::as_ptr(&table.load_closure().expect("closure"));
        let barrier = Arc::new(Barrier::new(4));
        let queries_ok = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::new();
        for _ in 0..3 {
            let tbl = Arc::clone(&table);
            let bar = Arc::clone(&barrier);
            let ok_cnt = Arc::clone(&queries_ok);
            handles.push(thread::spawn(move || {
                let frame_ov = tbl
                    .build_frame_overlay(&FrameOverlayInput {
                        active_quotes: vec![EdgeQuote::new(
                            "e-0-3",
                            U256::from(1_000_000u64),
                            U256::from(1_040_000u64),
                        )],
                        ..Default::default()
                    })
                    .expect("ov");
                bar.wait();
                for _ in 0..8 {
                    let out = UnifiedEnumKernel::enumerate(
                        &tbl,
                        UnifiedEnumQuery {
                            mode: UnifiedEnumMode::OverlayAnchored {
                                overlay: &frame_ov,
                                require_overlay_edge: true,
                                required_role_mask: 1,
                            },
                            funding_tokens: &[weth_id],
                            funding_empty: false,
                            min_spread_bps: 10.0,
                            max_hops: 4,
                            allow_repeated_pools: false,
                            allow_repeated_tokens: false,
                            allow_protocol_repeats: false,
                            prefix_pruning_enabled: true,
                            max_prefix_drawdown_bps: 500.0,
                            max_results: Some(112),
                            threads: 1,
                            memory_limit_bytes: 128.0 * 1024.0 * 1024.0,
                            deadline_at_ms: f64::INFINITY,
                            cancel_flag: None,
                            clock: None,
                        },
                    )
                    .expect("hot query");
                    assert!(!out.cycles.is_empty());
                    ok_cnt.fetch_add(1, Ordering::Relaxed);
                }
            }));
        }

        let mut sh_disabled = BTreeSet::new();
        sh_disabled.insert("e-1-2".to_string());
        barrier.wait();
        let refreshed = table.refresh_upper_bounds_on_bulk_pool(&sh_disabled, &HashMap::new());
        assert!(refreshed);
        for h in handles {
            h.join().expect("reader thread");
        }
        assert_eq!(queries_ok.load(Ordering::Relaxed), 24);
        let ptr_after = Arc::as_ptr(&table.load_closure().expect("closure"));
        assert_ne!(ptr_before, ptr_after, "R-22 atomic pointer swap must occur");
        // Verify poisoned edge e-1-2 is no longer present in refreshed closure upper bounds!
        let t1_id = table.token_id(&tokens[1]).expect("t1");
        let t2_id = table.token_id(&tokens[2]).expect("t2");
        assert!(
            table
                .load_closure()
                .expect("closure")
                .pair_span(t1_id, t2_id)
                .is_none(),
            "disabled poisoned edge must be masked in refreshed FrozenClosureTable"
        );
    }

    #[test]
    fn prefix_bounds_dual_bound_and_worker_workspace_reuse() {
        let pb = PrefixBounds::new(true, 500.0); // floor = 9500 (0.95)
        assert_eq!(pb.check_fast(0.96, false), PrefixCheckOutcome::Accept);
        assert_eq!(pb.check_fast(0.94, false), PrefixCheckOutcome::Reject);
        assert_eq!(pb.check_fast(0.95, false), PrefixCheckOutcome::NeedExact);
        assert_eq!(pb.check_fast(0.99, true), PrefixCheckOutcome::NeedExact);

        let (ws1, reused1) = UnifiedWorkerState::acquire(16, 16, 6, false);
        let _ = reused1;
        ws1.release();
        let (ws2, reused2) = UnifiedWorkerState::acquire(16, 16, 6, false);
        assert!(reused2, "second acquire on same thread must reuse workspace");
        assert!(ws2.reuse_count >= 1);
        ws2.release();
    }

    /// Tiny clean brute-force small-graph cycle oracle for E2E verification (`E2E #3`, `P0-04`).
    fn brute_force_table_cycles(
        edges: &[UnifiedEdgeSpec],
        quotes: &HashMap<String, (U256, U256)>,
        funding_tok: Address,
        min_spread_bps: u64,
        max_hops: usize,
        allow_repeated_pools: bool,
    ) -> HashSet<String> {
        let mut adj: HashMap<Address, Vec<usize>> = HashMap::new();
        for (i, e) in edges.iter().enumerate() {
            if e.conversion && quotes.get(&e.edge_id).is_some_and(|(a, b)| !a.is_zero() && !b.is_zero()) {
                adj.entry(e.token_in).or_default().push(i);
            }
        }
        let threshold = BigUint::from(10_000u64 + min_spread_bps);
        let mut out = HashSet::new();

        #[allow(clippy::too_many_arguments)]
        fn dfs(
            edges: &[UnifiedEdgeSpec],
            quotes: &HashMap<String, (U256, U256)>,
            adj: &HashMap<Address, Vec<usize>>,
            start: Address,
            curr: Address,
            max_hops: usize,
            allow_repeated_pools: bool,
            threshold: &BigUint,
            path: &mut Vec<usize>,
            visited_toks: &mut Vec<Address>,
            used_pools: &mut Vec<String>,
            num: &BigUint,
            den: &BigUint,
            out: &mut HashSet<String>,
        ) {
            if path.len() >= 2 && curr == start {
                if num * 10_000u32 > den * threshold {
                    let eids: Vec<String> = path.iter().map(|&i| edges[i].edge_id.clone()).collect();
                    out.insert(canonical_cycle_route_key(&eids));
                }
                return;
            }
            if path.len() >= max_hops {
                return;
            }
            let Some(nexts) = adj.get(&curr) else {
                return;
            };
            for &ei in nexts {
                let e = &edges[ei];
                if e.token_in == e.token_out || path.contains(&ei) {
                    continue;
                }
                if !allow_repeated_pools && used_pools.contains(&e.instance_key) {
                    continue;
                }
                if e.token_out != start && visited_toks.contains(&e.token_out) {
                    continue;
                }
                let &(ai, ao) = quotes.get(&e.edge_id).expect("quote");
                let nn = num * BigUint::from_bytes_be(&ao.to_be_bytes::<32>());
                let nd = den * BigUint::from_bytes_be(&ai.to_be_bytes::<32>());
                path.push(ei);
                visited_toks.push(e.token_out);
                used_pools.push(e.instance_key.clone());
                dfs(
                    edges,
                    quotes,
                    adj,
                    start,
                    e.token_out,
                    max_hops,
                    allow_repeated_pools,
                    threshold,
                    path,
                    visited_toks,
                    used_pools,
                    &nn,
                    &nd,
                    out,
                );
                used_pools.pop();
                visited_toks.pop();
                path.pop();
            }
        }

        let one = BigUint::from(1u32);
        let mut path = Vec::new();
        let mut visited_toks = vec![funding_tok];
        let mut used_pools = Vec::new();
        dfs(
            edges,
            quotes,
            &adj,
            funding_tok,
            funding_tok,
            max_hops,
            allow_repeated_pools,
            &threshold,
            &mut path,
            &mut visited_toks,
            &mut used_pools,
            &one,
            &one,
            &mut out,
        );
        out
    }

    /// E2E #2 (`P0-02`): Real `BlockSnapshot -> UnifiedEnumTable::from_block_snapshot()` preserves
    /// `StaticEdgeRecord::is_protocol` / `conversion` / `leaves_standing_position` and recalls the
    /// 4-hop ERC-4626 protocol-repeat cycle (`WETH -> USDE -> sUSDE -> USDE -> WETH`) in BOTH
    /// `BlockScan` AND `OverlayAnchored`!
    #[test]
    fn e2e_02_p0_02_block_snapshot_erc4626_4hop_protocol_repeat_blockscan_and_overlay() {
        let mk_static = |edge_id: &str,
                         pool: Address,
                         inst: &str,
                         tin: Address,
                         tout: Address,
                         is_protocol: bool| StaticEdgeRecord {
            edge_id: edge_id.into(),
            pool_address: pool,
            instance_key: inst.into(),
            token_in: tin,
            token_out: tout,
            state_resource_key: inst.into(),
            conflict_resources: vec![inst.into()],
            is_standby: false,
            is_protocol,
            conversion: true,
            leaves_standing_position: false,
            slot_kind: if is_protocol { "protocol".into() } else { "swap".into() },
            protocol_action: is_protocol.then(|| "erc4626".into()),
            edge_kind: if is_protocol { "protocol".into() } else { "swap".into() },
        };

        let topo = StaticTopology::build(
            1,
            "fp-erc4626-e2e2",
            B256::repeat_byte(0x22),
            vec![
                mk_static("erc-e1", addr(0x51), "p-erc-1", WETH, USDE, false),
                mk_static("erc-e2", addr(0x52), "p-erc-2", USDE, SUSDE, true),
                mk_static("erc-e3", addr(0x53), "p-erc-3", SUSDE, USDE, true),
                mk_static("erc-e4", addr(0x54), "p-erc-4", USDE, WETH, false),
            ],
        );

        let mut qo = QuoteOverlay {
            block_number: 26_708_701,
            block_hash: B256::repeat_byte(0xbc),
            ..QuoteOverlay::default()
        };
        // Make the 2-hop WETH <-> USDE roundtrip slightly negative (0.99 * 0.99 = 0.9801),
        // while the 4-hop ERC-4626 protocol-repeat cycle WETH -> USDE -> sUSDE -> USDE -> WETH
        // is strictly profitable (0.99 * 1.03 * 1.03 * 0.99 = 1.03978809, +397.88 bps)!
        qo.quotes.insert(
            "erc-e1".into(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(1_000_000u64),
                amount_out_raw: U256::from(990_000u64),
            },
        );
        qo.quotes.insert(
            "erc-e2".into(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(1_000_000u64),
                amount_out_raw: U256::from(1_030_000u64),
            },
        );
        qo.quotes.insert(
            "erc-e3".into(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(1_000_000u64),
                amount_out_raw: U256::from(1_030_000u64),
            },
        );
        qo.quotes.insert(
            "erc-e4".into(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(1_000_000u64),
                amount_out_raw: U256::from(990_000u64),
            },
        );
        qo.token_to_weth_ratios.insert(USDE, TokenMarkRate::one());
        qo.token_to_weth_ratios.insert(SUSDE, TokenMarkRate::one());

        let snap = BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_708_701,
            block_hash: B256::repeat_byte(0xbc),
            parent_hash: B256::repeat_byte(0xbb),
            timestamp_sec: 1_798_000_012,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_500_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(qo),
        };

        let table = UnifiedEnumTable::from_block_snapshot(&snap, WETH, true).expect("from_snapshot");
        let closure = table.load_closure().expect("closure");
        assert!(
            closure.graph_has_protocol(),
            "P0-02: FrozenClosureTable::graph_has_protocol() must reflect StaticEdgeRecord::is_protocol"
        );

        let weth_id = table.token_id(&WETH).expect("weth id");
        let expected_key = canonical_cycle_route_key(&[
            "erc-e1".into(),
            "erc-e2".into(),
            "erc-e3".into(),
            "erc-e4".into(),
        ]);

        // 1. BlockScan cold scan recalls 4-hop ERC-4626 repeat!
        let bs = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 4,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: true,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(112),
                threads: 2,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("blockscan erc4626");
        assert!(
            bs.cycles
                .iter()
                .any(|c| canonical_cycle_route_key(&c.edge_ids) == expected_key),
            "E2E #2 FAIL: BlockScan missed 4-hop ERC-4626 repeat from BlockSnapshot"
        );

        // 2. OverlayAnchored recalls 4-hop ERC-4626 repeat!
        let ov = table
            .build_frame_overlay(&FrameOverlayInput {
                active_quotes: vec![EdgeQuote::new(
                    "erc-e1",
                    U256::from(1_000_000u64),
                    U256::from(995_000u64),
                )],
                ..Default::default()
            })
            .expect("overlay");
        let ov_res = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::OverlayAnchored {
                    overlay: &ov,
                    require_overlay_edge: true,
                    required_role_mask: 1,
                },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 4,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: true,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(112),
                threads: 2,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("overlay erc4626");
        assert!(
            ov_res
                .cycles
                .iter()
                .any(|c| canonical_cycle_route_key(&c.edge_ids) == expected_key),
            "E2E #2 FAIL: OverlayAnchored missed 4-hop ERC-4626 repeat from BlockSnapshot"
        );

        // 3. When allow_protocol_repeats=false, the repeated USDE cycle is properly rejected!
        let dis_res = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 4,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(112),
                threads: 1,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("disallowed");
        assert!(dis_res.cycles.is_empty());
    }

    /// E2E #3 (`P0-03`): Unvalued 5-hop (`WETH -> A -> B -> C -> D -> WETH`) and 6-hop
    /// (`WETH -> A -> B -> C -> D -> E -> WETH`) long-tail cycles where intermediate tokens lack
    /// WETH marks MUST be preserved 100% losslessly via telescoping BFS scales and match the exact
    /// brute-force oracle!
    #[test]
    fn e2e_03_p0_03_unvalued_5hop_and_6hop_long_tail_cycles_match_exact_oracle() {
        let tok_a = addr(0xa1);
        let tok_b = addr(0xa2);
        let tok_c = addr(0xa3);
        let tok_d = addr(0xa4);
        let tok_e = addr(0xa5);

        // 5-hop audit counterexample (each edge 100 -> 101 => exact 1.01^5 = 1.0510100501, +510.10 bps)
        // PLUS 6-hop unvalued chain via tok_e (100 -> 101 => exact 1.01^6 = 1.061520150601, +615.20 bps).
        // Deliberately OMIT token_marks for tok_a and tok_e (testing 3-hop valuation limit AND completely
        // unmarked chains!).
        let edges = vec![
            mk_spec("h5-1", addr(0x61), "p61", WETH, tok_a, false, false, None),
            mk_spec("h5-2", addr(0x62), "p62", tok_a, tok_b, false, false, None),
            mk_spec("h5-3", addr(0x63), "p63", tok_b, tok_c, false, false, None),
            mk_spec("h5-4", addr(0x64), "p64", tok_c, tok_d, false, false, None),
            mk_spec("h5-5", addr(0x65), "p65", tok_d, WETH, false, false, None),
            // 6-hop detour: tok_d -> tok_e -> WETH (tok_e also unvalued!)
            mk_spec("h6-5", addr(0x66), "p66", tok_d, tok_e, false, false, None),
            mk_spec("h6-6", addr(0x67), "p67", tok_e, WETH, false, false, None),
        ];
        let mut base_quotes = HashMap::new();
        for e in &edges {
            base_quotes.insert(
                e.edge_id.clone(),
                (U256::from(100_000u64), U256::from(101_000u64)),
            );
        }
        // Only WETH, D, C, B have marks (exact 3-hop reverse propagation limit from P0-03; A & E have NO marks!).
        let mut marks = BTreeMap::new();
        marks.insert(WETH, TokenMarkRate::one());
        marks.insert(tok_d, TokenMarkRate::one());
        marks.insert(tok_c, TokenMarkRate::one());
        marks.insert(tok_b, TokenMarkRate::one());

        let table = UnifiedEnumTable::build(UnifiedTableBuildInput {
            static_topology: None,
            edges: edges.clone(),
            base_quotes: base_quotes.clone(),
            token_marks: marks,
            base_disabled_edge_ids: BTreeSet::new(),
            standby_edge_ids: BTreeSet::new(),
            public_quote_edge_ids: BTreeSet::new(),
            weth_address: WETH,
            hop_tokens_per_step: 0,
            allow_protocol_repeats: false,
            initial_hub_tokens: vec![WETH],
        })
        .expect("build unvalued 5-6 hop table");

        let weth_id = table.token_id(&WETH).expect("weth");
        let oracle = brute_force_table_cycles(&edges, &base_quotes, WETH, 10, 6, false);
        assert_eq!(oracle.len(), 2, "oracle must find both 5-hop and 6-hop cycles");

        for prefix_pruning_enabled in [false, true] {
            let bs = UnifiedEnumKernel::enumerate(
                &table,
                UnifiedEnumQuery {
                    mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
                    funding_tokens: &[weth_id],
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 6,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats: false,
                    prefix_pruning_enabled,
                    max_prefix_drawdown_bps: 500.0,
                    max_results: None,
                    threads: 2,
                    memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                    deadline_at_ms: f64::INFINITY,
                    cancel_flag: None,
                    clock: None,
                },
            )
            .expect("blockscan unvalued 5-6 hop");

            let got: HashSet<String> = bs
                .cycles
                .iter()
                .map(|c| canonical_cycle_route_key(&c.edge_ids))
                .collect();
            assert_eq!(
                got, oracle,
                "E2E #3 FAIL (prefix_pruning={prefix_pruning_enabled}): must match exact brute-force oracle for 5-hop and 6-hop unvalued cycles"
            );
            let c5 = bs.cycles.iter().find(|c| c.hops == 5).expect("5-hop cycle");
            assert!((c5.spread_bps - 510.100501).abs() < 1e-3);
            let c6 = bs.cycles.iter().find(|c| c.hops == 6).expect("6-hop cycle");
            assert!((c6.spread_bps - 615.201506).abs() < 1e-3);
        }

        // Also test OverlayAnchored on the WETH-valued leg `h5-5` (`D -> WETH`) closing through unvalued `WETH -> A -> B`!
        let ov = table
            .build_frame_overlay(&FrameOverlayInput {
                active_quotes: vec![EdgeQuote::new(
                    "h5-5",
                    U256::from(100_000u64),
                    U256::from(102_000u64),
                )],
                ..Default::default()
            })
            .expect("ov");
        let ov_res = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::OverlayAnchored {
                    overlay: &ov,
                    require_overlay_edge: true,
                    required_role_mask: 1,
                },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 6,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(112),
                threads: 2,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("overlay unvalued 5-hop");
        assert!(
            ov_res.cycles.iter().any(|c| c.hops == 5),
            "E2E #3: OverlayAnchored must also traverse unvalued base legs WETH->A->B"
        );
    }

    /// E2E #4 (`P0-05`): High-degree hub BlockScan stress test proving:
    /// 1. ZERO `O(deg^2)` Cartesian explosion (`N x N` hub edges stay O(E) bounded with full 6 hops / 112 candidates / 28 seats!);
    /// 2. Explicit `memory_limit_bytes` guard returns `memory_limit_hit == true` cleanly without OOM;
    /// 3. `< 1 ms` inner-loop `cancel_flag` abort & deterministic `VirtualClock` deadline WITHOUT shrinking search space!
    #[test]
    fn e2e_04_p0_05_high_degree_hub_blockscan_bounded_memory_and_sub_1ms_cancel() {
        let tok_x = WETH;
        let tok_h = addr(0x71);
        let tok_y = addr(0x72);
        // 3,000 incoming X->H + 3,000 outgoing H->Y = 9,000,000 Cartesian pairs (would explode old BlockScan),
        // yet only 6,001 edges in O(E) streaming closure!
        let fanout = 3_000usize;
        let mut edges = Vec::with_capacity(fanout * 2 + 1);
        let mut base_quotes = HashMap::with_capacity(fanout * 2 + 1);
        let mut seq = 1u32;
        for i in 0..fanout {
            let p_in = Address::from_slice(&[
                0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x01, 0, (seq >> 8) as u8, seq as u8,
            ]);
            seq += 1;
            let eid_in = format!("xh-{i}");
            edges.push(mk_spec(
                &eid_in,
                p_in,
                &format!("p-xh-{i}"),
                tok_x,
                tok_h,
                false,
                false,
                Some(100.0),
            ));
            // Strictly decreasing rates from 1.0500 down to 1.0200 so top-112 B&B converges immediately!
            let out_in = 1_050_000u64 - (i as u64) * 10;
            base_quotes.insert(eid_in, (U256::from(1_000_000u64), U256::from(out_in)));

            let p_out = Address::from_slice(&[
                0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x02, 0, (seq >> 8) as u8, seq as u8,
            ]);
            seq += 1;
            let eid_out = format!("hy-{i}");
            edges.push(mk_spec(
                &eid_out,
                p_out,
                &format!("p-hy-{i}"),
                tok_h,
                tok_y,
                false,
                false,
                Some(100.0),
            ));
            let out_out = 1_050_000u64 - (i as u64) * 10;
            base_quotes.insert(eid_out, (U256::from(1_000_000u64), U256::from(out_out)));
        }
        edges.push(mk_spec(
            "yx-close",
            addr(0x79),
            "p-yx-close",
            tok_y,
            tok_x,
            false,
            false,
            Some(100.0),
        ));
        base_quotes.insert(
            "yx-close".into(),
            (U256::from(1_000_000u64), U256::from(1_010_000u64)),
        );

        let mut marks = BTreeMap::new();
        marks.insert(tok_x, TokenMarkRate::one());
        marks.insert(tok_h, TokenMarkRate::one());
        marks.insert(tok_y, TokenMarkRate::one());

        let table = Arc::new(
            UnifiedEnumTable::build(UnifiedTableBuildInput {
                static_topology: None,
                edges,
                base_quotes,
                token_marks: marks,
                base_disabled_edge_ids: BTreeSet::new(),
                standby_edge_ids: BTreeSet::new(),
                public_quote_edge_ids: BTreeSet::new(),
                weth_address: WETH,
                hop_tokens_per_step: 0,
                allow_protocol_repeats: false,
                initial_hub_tokens: vec![WETH],
            })
            .expect("build high-degree hub table"),
        );
        let weth_id = table.token_id(&WETH).expect("weth");

        // 1. Bounded 6-hop / 112-candidate / 28-seat run finishes cleanly with ZERO Cartesian explosion!
        let res = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 6,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(DEFAULT_UNIFIED_SCAN_CAP),
                threads: 4,
                memory_limit_bytes: 32.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("bounded high-degree blockscan");
        assert!(!res.cancelled);
        assert!(!res.memory_limit_hit);
        assert_eq!(res.cycles.len(), DEFAULT_UNIFIED_SCAN_CAP);
        // Best cycle [xh-0, hy-0, yx-close] MUST be #1!
        assert_eq!(
            canonical_cycle_route_key(&res.cycles[0].edge_ids),
            canonical_cycle_route_key(&["xh-0".into(), "hy-0".into(), "yx-close".into()])
        );
        let sel = UnifiedSeatSelector::select(&UnifiedSeatSelectionRequest {
            cycles: &res.cycles,
            index: table.topology_index(),
            active_quotes: &HashMap::new(),
            base_quotes: table.base_quotes(),
            token_marks: table.base_marks(),
            extra_marks: &BTreeMap::new(),
            weth_address: WETH,
            disabled_edge_ids: &BTreeSet::new(),
            rejected_pool_instance_keys: &HashSet::new(),
            touched_instance_keys: &HashSet::new(),
            incumbent_route_edge_ids: None,
            max_cycles: DEFAULT_UNIFIED_MAX_SEATS,
            distinct_scan_cap: DEFAULT_UNIFIED_SCAN_CAP,
            multi_cycle_packing_enabled: true,
            requested_fine_top_k: Some(DEFAULT_UNIFIED_MAX_SEATS),
            use_two_sided_capacity: false,
        });
        assert_eq!(sel.finalized.selected_seats.len(), DEFAULT_UNIFIED_MAX_SEATS);

        // 2. Explicit `memory_limit_bytes` guard: uncapped scan with tiny 64 KiB budget returns
        //    `memory_limit_hit == true` and `phase == "memory_limit"` cleanly (ZERO OOM)!
        let mem_res = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 6,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: false,
                max_prefix_drawdown_bps: 500.0,
                max_results: None,
                threads: 2,
                memory_limit_bytes: 64.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("memory bounded");
        assert!(
            mem_res.memory_limit_hit,
            "E2E #4: tight memory_limit_bytes must report memory_limit_hit=true"
        );
        assert_eq!(mem_res.stats.phase, "memory_limit");

        // 3. Mid-flight inner-loop `cancel_flag` aborts in < 1 ms on uncapped 9M-pair hub!
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_trigger = Arc::clone(&cancel);
        let tbl_bg = Arc::clone(&table);
        let handle = thread::spawn(move || {
            UnifiedEnumKernel::enumerate(
                &tbl_bg,
                UnifiedEnumQuery {
                    mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
                    funding_tokens: &[weth_id],
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 6,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats: false,
                    prefix_pruning_enabled: false,
                    max_prefix_drawdown_bps: 500.0,
                    max_results: None,
                    threads: 2,
                    memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                    deadline_at_ms: f64::INFINITY,
                    cancel_flag: Some(&cancel),
                    clock: None,
                },
            )
            .expect("mid-flight cancel")
        });
        thread::sleep(std::time::Duration::from_millis(2));
        let t_cancel = Instant::now();
        cancel_trigger.store(true, Ordering::Release);
        let c_res = handle.join().expect("join");
        let abort_ms = t_cancel.elapsed().as_secs_f64() * 1000.0;
        assert!(c_res.cancelled, "mid-flight cancel must set cancelled=true");
        assert!(
            abort_ms < 1.0,
            "E2E #4 FAIL: inner-loop cancel took {abort_ms:.3} ms >= 1.0 ms"
        );

        // 4. Deterministic VirtualClock deadline expiration!
        let vclock = VirtualClock::new(1_700_000_010_000);
        let dl_res = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 6,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(DEFAULT_UNIFIED_SCAN_CAP),
                threads: 2,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                deadline_at_ms: 1_700_000_005_000.0,
                cancel_flag: None,
                clock: Some(&vclock),
            },
        )
        .expect("expired deadline");
        assert!(dl_res.stats.deadline_hit);
        assert!(dl_res.cycles.is_empty());
    }

    /// E2E #5 (`P0-06`): Same-block self-heal downgrade (`1.10 -> 0.90`) AND disable (`disabled`)
    /// through BOTH `UnifiedEnumTable::refresh_upper_bounds_on_bulk_pool` AND direct
    /// `JointSessionState::refresh_frozen_closure_with_self_heal`: proves single authoritative
    /// `ArcSwap` state so NEITHER 2-hop NOR deep search NOR anchor discovery NOR exact `BigUint`
    /// ratio computation ever emits the stale `+10%` cycle!
    #[test]
    fn e2e_05_p0_06_same_block_self_heal_downgrade_and_disable_never_emit_stale_cycle() {
        let mut base_quotes = HashMap::new();
        // Stale +10% poisoned edge: WETH -> USDC (1.10), plus USDC -> WETH (1.00) -> 2-hop +10%
        base_quotes.insert("ab-poison".into(), (U256::from(1_000u64), U256::from(1_100u64)));
        base_quotes.insert("ba-base".into(), (U256::from(1_000u64), U256::from(1_000u64)));
        // 3-hop using ab-poison: WETH -> USDC (1.10) -> DAI (1.00) -> WETH (1.00) -> +10%
        base_quotes.insert("bc-mid".into(), (U256::from(1_000u64), U256::from(1_000u64)));
        base_quotes.insert("ca-close".into(), (U256::from(1_000u64), U256::from(1_000u64)));
        // Deep high-boost 3-hop using ab-poison: WETH -> USDC (1.10 -> downgraded 0.90) -> USDT (1.20) -> WETH (1.00)
        // Before downgrade: 1.10 * 1.20 = 1.32 (+3200 bps); AFTER downgrade: 0.90 * 1.20 = 1.08 (+800 bps)!
        base_quotes.insert("bd-boost".into(), (U256::from(1_000u64), U256::from(1_200u64)));
        base_quotes.insert("da-close".into(), (U256::from(1_000u64), U256::from(1_000u64)));
        // Healthy independent backup cycle: WETH -> USDE (1.02) -> WETH (1.00) (+200 bps)
        base_quotes.insert("ok-1".into(), (U256::from(1_000u64), U256::from(1_020u64)));
        base_quotes.insert("ok-2".into(), (U256::from(1_000u64), U256::from(1_000u64)));

        let mut marks = BTreeMap::new();
        for t in [WETH, USDC, DAI, USDT, USDE] {
            marks.insert(t, TokenMarkRate::one());
        }

        let table = UnifiedEnumTable::build(UnifiedTableBuildInput {
            static_topology: None,
            edges: vec![
                mk_spec("ab-poison", addr(0x81), "p81", WETH, USDC, false, false, None),
                mk_spec("ba-base", addr(0x82), "p82", USDC, WETH, false, false, None),
                mk_spec("bc-mid", addr(0x83), "p83", USDC, DAI, false, false, None),
                mk_spec("ca-close", addr(0x84), "p84", DAI, WETH, false, false, None),
                mk_spec("bd-boost", addr(0x85), "p85", USDC, USDT, false, false, None),
                mk_spec("da-close", addr(0x86), "p86", USDT, WETH, false, false, None),
                mk_spec("ok-1", addr(0x87), "p87", WETH, USDE, false, false, None),
                mk_spec("ok-2", addr(0x88), "p88", USDE, WETH, false, false, None),
            ],
            base_quotes,
            token_marks: marks,
            base_disabled_edge_ids: BTreeSet::new(),
            standby_edge_ids: BTreeSet::new(),
            public_quote_edge_ids: BTreeSet::new(),
            weth_address: WETH,
            hop_tokens_per_step: 0,
            allow_protocol_repeats: false,
            initial_hub_tokens: vec![WETH],
        })
        .expect("build");

        let weth_id = table.token_id(&WETH).expect("weth");
        let ab_slot = table.edge_slot("ab-poison").expect("ab");
        let ba_slot = table.edge_slot("ba-base").expect("ba");
        let bd_slot = table.edge_slot("bd-boost").expect("bd");
        let stale_2hop = canonical_cycle_route_key(&["ab-poison".into(), "ba-base".into()]);
        let stale_3hop = canonical_cycle_route_key(&[
            "ab-poison".into(),
            "bc-mid".into(),
            "ca-close".into(),
        ]);
        let boosted_3hop = canonical_cycle_route_key(&[
            "ab-poison".into(),
            "bd-boost".into(),
            "da-close".into(),
        ]);
        let healthy_2hop = canonical_cycle_route_key(&["ok-1".into(), "ok-2".into()]);

        // Pre-condition: before self-heal, stale +10% 2-hop and 3-hop ARE present!
        let before = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 6,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: None,
                threads: 2,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("before");
        assert!(before
            .cycles
            .iter()
            .any(|c| canonical_cycle_route_key(&c.edge_ids) == stale_2hop));
        assert!(before
            .cycles
            .iter()
            .any(|c| canonical_cycle_route_key(&c.edge_ids) == stale_3hop));

        // Step A: Same-block self-heal DOWNGRADE `ab-poison`: 1.10 -> 0.90!
        let mut downgraded = HashMap::new();
        downgraded.insert(
            "ab-poison".to_string(),
            (U256::from(1_000u64), U256::from(900u64)),
        );
        assert!(table.refresh_upper_bounds_on_bulk_pool(&BTreeSet::new(), &downgraded));

        // Verify cold BlockScan, seeded stale pair, AND seeded boosted pair all see exact 0.90!
        for (expect_boosted, mode) in [
            (true, UnifiedEnumMode::BlockScan { signal_pairs: None }),
            (
                false,
                UnifiedEnumMode::BlockScan {
                    signal_pairs: Some(&[(ab_slot, ba_slot)]),
                },
            ),
            (
                true,
                UnifiedEnumMode::BlockScan {
                    signal_pairs: Some(&[(ab_slot, bd_slot)]),
                },
            ),
        ] {
            let after_dg = UnifiedEnumKernel::enumerate(
                &table,
                UnifiedEnumQuery {
                    mode,
                    funding_tokens: &[weth_id],
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 6,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats: false,
                    prefix_pruning_enabled: true,
                    max_prefix_drawdown_bps: 500.0,
                    max_results: None,
                    threads: 2,
                    memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                    deadline_at_ms: f64::INFINITY,
                    cancel_flag: None,
                    clock: None,
                },
            )
            .expect("after downgrade");
            assert!(
                !after_dg
                    .cycles
                    .iter()
                    .any(|c| canonical_cycle_route_key(&c.edge_ids) == stale_2hop),
                "E2E #5 FAIL: stale +10% 2-hop cycle leaked after self-heal downgrade to 0.90"
            );
            assert!(
                !after_dg
                    .cycles
                    .iter()
                    .any(|c| canonical_cycle_route_key(&c.edge_ids) == stale_3hop),
                "E2E #5 FAIL: stale +10% 3-hop cycle leaked after self-heal downgrade to 0.90"
            );
            // Boosted 3-hop must carry EXACT downgraded ratio 0.90 * 1.20 = 1.08 (+800 bps), NEVER stale 1.32!
            if expect_boosted {
                let c_boost = after_dg
                    .cycles
                    .iter()
                    .find(|c| canonical_cycle_route_key(&c.edge_ids) == boosted_3hop)
                    .expect("E2E #5: boosted 3-hop with patched 0.90 * 1.20 = +800 bps must be emitted");
                assert!(
                    (c_boost.spread_bps - 800.0).abs() < 1e-6,
                    "E2E #5 FAIL: exact ratio must use patched 0.90 (800 bps), got {}",
                    c_boost.spread_bps
                );
            }
        }

        // Step B: Same-block self-heal DISABLE `ab-poison` directly via `JointSessionState`
        // (proving ZERO dual-cache split with `UnifiedEnumTable`!)
        {
            let guard = table.session().read().expect("read lock");
            let mut dis_set = HashSet::new();
            dis_set.insert(ab_slot);
            assert!(guard.refresh_frozen_closure_with_self_heal(&dis_set, &HashMap::new()));
        }

        let after_dis = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 6,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: None,
                threads: 2,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("after disable");
        assert!(
            after_dis
                .cycles
                .iter()
                .all(|c| !c.edge_ids.iter().any(|e| e == "ab-poison")),
            "E2E #5 FAIL: disabled ab-poison must NEVER appear in any cycle after session refresh"
        );
        assert!(
            after_dis
                .cycles
                .iter()
                .any(|c| canonical_cycle_route_key(&c.edge_ids) == healthy_2hop),
            "E2E #5: healthy backup cycle must remain intact after disabling poisoned edge"
        );

        // OverlayAnchored on `ba-base` must ALSO never resurrect disabled `ab-poison`!
        let ov_ba = table
            .build_frame_overlay(&FrameOverlayInput {
                active_quotes: vec![EdgeQuote::new(
                    "ba-base",
                    U256::from(1_000u64),
                    U256::from(1_050u64),
                )],
                ..Default::default()
            })
            .expect("ov_ba");
        assert!(ov_ba.is_blocked("ab-poison"));
        let ov_dis = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::OverlayAnchored {
                    overlay: &ov_ba,
                    require_overlay_edge: true,
                    required_role_mask: 1,
                },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 6,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(112),
                threads: 2,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("overlay after disable");
        assert!(ov_dis
            .cycles
            .iter()
            .all(|c| !c.edge_ids.iter().any(|e| e == "ab-poison")));
    }

    /// `P0-04` Regression Test: Optional 2-Pool-Core query mask.
    /// Multi-asset pool P reused across `A -> B (Pool P) -> C (Pool P) -> A (Pool Q)`:
    /// - `allow_repeated_pools = true`: PRESERVED in BOTH `BlockScan` AND `OverlayAnchored`!
    /// - `allow_repeated_pools = false`: PRUNED in BOTH `BlockScan` AND `OverlayAnchored`!
    #[test]
    fn p0_04_two_pool_core_optional_mask_preserves_multi_asset_pool_when_allow_repeated_pools() {
        let pool_p = addr(0x91);
        let pool_q = addr(0x92);
        let edges = vec![
            mk_spec("ab-p", pool_p, "pool-p", WETH, USDC, false, false, None),
            mk_spec("bc-p", pool_p, "pool-p", USDC, DAI, false, false, None),
            mk_spec("ca-q", pool_q, "pool-q", DAI, WETH, false, false, None),
        ];
        let mut base_quotes = HashMap::new();
        base_quotes.insert("ab-p".into(), (U256::from(1_000u64), U256::from(1_030u64)));
        base_quotes.insert("bc-p".into(), (U256::from(1_000u64), U256::from(1_030u64)));
        base_quotes.insert("ca-q".into(), (U256::from(1_000u64), U256::from(1_000u64)));
        let mut marks = BTreeMap::new();
        for t in [WETH, USDC, DAI] {
            marks.insert(t, TokenMarkRate::one());
        }

        let table = UnifiedEnumTable::build(UnifiedTableBuildInput {
            static_topology: None,
            edges: edges.clone(),
            base_quotes: base_quotes.clone(),
            token_marks: marks,
            base_disabled_edge_ids: BTreeSet::new(),
            standby_edge_ids: BTreeSet::new(),
            public_quote_edge_ids: BTreeSet::new(),
            weth_address: WETH,
            hop_tokens_per_step: 0,
            allow_protocol_repeats: false,
            initial_hub_tokens: vec![WETH],
        })
        .expect("build");
        let weth_id = table.token_id(&WETH).expect("weth");
        let expected_key = canonical_cycle_route_key(&["ab-p".into(), "bc-p".into(), "ca-q".into()]);

        // 1. BlockScan with allow_repeated_pools = true -> MUST preserve!
        let bs_allow = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 4,
                allow_repeated_pools: true,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: None,
                threads: 2,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("bs allow");
        assert!(
            bs_allow
                .cycles
                .iter()
                .any(|c| canonical_cycle_route_key(&c.edge_ids) == expected_key),
            "P0-04 FAIL: BlockScan with allow_repeated_pools=true must preserve A->B(P)->C(P)->A(Q)"
        );

        // 2. BlockScan with allow_repeated_pools = false -> MUST prune!
        let bs_deny = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 4,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: None,
                threads: 2,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("bs deny");
        assert!(
            bs_deny.cycles.is_empty(),
            "P0-04 FAIL: BlockScan with allow_repeated_pools=false must prune repeated Pool P"
        );

        // 3. OverlayAnchored on `ca-q`: allow_repeated_pools=true preserves, false prunes!
        let ov = table
            .build_frame_overlay(&FrameOverlayInput {
                active_quotes: vec![EdgeQuote::new(
                    "ca-q",
                    U256::from(1_000u64),
                    U256::from(1_010u64),
                )],
                ..Default::default()
            })
            .expect("ov");
        let ov_allow = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::OverlayAnchored {
                    overlay: &ov,
                    require_overlay_edge: true,
                    required_role_mask: 1,
                },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 4,
                allow_repeated_pools: true,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(112),
                threads: 2,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("ov allow");
        assert!(ov_allow
            .cycles
            .iter()
            .any(|c| canonical_cycle_route_key(&c.edge_ids) == expected_key));

        let ov_deny = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::OverlayAnchored {
                    overlay: &ov,
                    require_overlay_edge: true,
                    required_role_mask: 1,
                },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 4,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(112),
                threads: 2,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("ov deny");
        assert!(ov_deny.cycles.is_empty());
    }

    /// `D1-F` Regression Test: `econ_rules::prepare_r3a_seat_selection` unconditionally zeroes
    /// `capacity_weth`, sets `has_capacity = false`, and ignores `depth_score` and `token_marks`!
    #[test]
    fn d1_f_prepare_r3a_seat_selection_zeroes_capacity_and_ignores_depth_score() {
        use crate::econ_rules::{
            bucket_and_rank_enumerated_cycles, prepare_r3a_seat_selection,
            EnumeratedCycleCandidate, R3aSeatPrepInput,
        };

        let mut base_quotes = HashMap::new();
        base_quotes.insert(
            "z1".into(),
            (
                U256::from(10_000_000_000_000_000_000u128),
                U256::from(50u64),
            ),
        );
        base_quotes.insert(
            "z2".into(),
            (
                U256::from(10_000_000_000_000_000_000u128),
                U256::from(10_000_000_000_000_000_000u128),
            ),
        );
        let mut marks = BTreeMap::new();
        marks.insert(WETH, TokenMarkRate::one());
        marks.insert(USDC, TokenMarkRate::one());

        let table = UnifiedEnumTable::build(UnifiedTableBuildInput {
            static_topology: None,
            edges: vec![
                mk_spec("z1", addr(0x98), "pz1", WETH, USDC, false, false, Some(f64::MAX)),
                mk_spec("z2", addr(0x99), "pz2", USDC, WETH, false, false, Some(10.0)),
            ],
            base_quotes,
            token_marks: marks,
            base_disabled_edge_ids: BTreeSet::new(),
            standby_edge_ids: BTreeSet::new(),
            public_quote_edge_ids: BTreeSet::new(),
            weth_address: WETH,
            hop_tokens_per_step: 0,
            allow_protocol_repeats: false,
            initial_hub_tokens: vec![WETH],
        })
        .expect("build");

        let ranked = bucket_and_rank_enumerated_cycles(
            vec![EnumeratedCycleCandidate {
                edge_ids: vec!["z1".into(), "z2".into()],
                spread_num: BigUint::from(105u32),
                spread_den: BigUint::from(100u32),
                spread_bps: 500.0,
                hops: 2,
            }],
            112,
        );
        let prep = prepare_r3a_seat_selection(&R3aSeatPrepInput {
            ranked_candidates: &ranked,
            pre_filter_reasons: &[],
            index: table.topology_index(),
            active_quotes: &HashMap::new(),
            base_quotes: table.base_quotes(),
            token_marks: table.base_marks(),
            weth_address: WETH,
            disabled_edge_ids: &BTreeSet::new(),
            rejected_pool_instance_keys: &HashSet::new(),
            touched_instance_keys: &HashSet::new(),
            incumbent_route_edge_ids: None,
            max_cycles: 28,
            distinct_scan_cap: 112,
            multi_cycle_packing_enabled: true,
            requested_fine_top_k: Some(3),
        });
        assert_eq!(prep.candidates[0].capacity_weth, BigUint::from(0u32));
        assert!(!prep.has_capacity);
        assert_eq!(prep.fine_top_k, 28);
    }

    /// `D1-A`: Same snapshot + overlay facts yield identical effective edges/quotes/disabled set
    /// across BlockScan and OverlayAnchored, and cross-stream / cross-block frames stay isolated.
    #[test]
    fn d1_a_same_snapshot_and_overlay_identical_effective_view_and_cross_block_isolation() {
        let mk_static = |edge_id: &str, pool: Address, inst: &str, tin: Address, tout: Address| {
            StaticEdgeRecord {
                edge_id: edge_id.into(),
                pool_address: pool,
                instance_key: inst.into(),
                token_in: tin,
                token_out: tout,
                state_resource_key: inst.into(),
                conflict_resources: vec![inst.into()],
                is_standby: false,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".into(),
                protocol_action: None,
                edge_kind: "swap".into(),
            }
        };
        let topo = StaticTopology::build(
            1,
            "fp-d1a",
            B256::repeat_byte(0xa1),
            vec![
                mk_static("d1a-e1", addr(0xb1), "p-b1", WETH, USDC),
                mk_static("d1a-e2", addr(0xb2), "p-b2", USDC, WETH),
                mk_static("d1a-e3", addr(0xb3), "p-b3", WETH, DAI),
                mk_static("d1a-e4", addr(0xb4), "p-b4", DAI, WETH),
            ],
        );
        let mk_snap = |block: u64, e1_out: u64| {
            let mut qo = QuoteOverlay {
                block_number: block,
                block_hash: B256::repeat_byte(block as u8),
                ..QuoteOverlay::default()
            };
            qo.quotes.insert(
                "d1a-e1".into(),
                EdgeQuoteEntry {
                    amount_in_raw: U256::from(1_000u64),
                    amount_out_raw: U256::from(e1_out),
                },
            );
            qo.quotes.insert(
                "d1a-e2".into(),
                EdgeQuoteEntry {
                    amount_in_raw: U256::from(1_000u64),
                    amount_out_raw: U256::from(1_000u64),
                },
            );
            qo.quotes.insert(
                "d1a-e3".into(),
                EdgeQuoteEntry {
                    amount_in_raw: U256::from(1_000u64),
                    amount_out_raw: U256::from(1_010u64),
                },
            );
            qo.quotes.insert(
                "d1a-e4".into(),
                EdgeQuoteEntry {
                    amount_in_raw: U256::from(1_000u64),
                    amount_out_raw: U256::from(1_000u64),
                },
            );
            qo.token_to_weth_ratios.insert(USDC, TokenMarkRate::one());
            qo.token_to_weth_ratios.insert(DAI, TokenMarkRate::one());
            BlockSnapshot {
                execution_epoch: 1,
                graph_generation: block,
                block_number: block,
                block_hash: B256::repeat_byte(block as u8),
                parent_hash: B256::repeat_byte((block - 1) as u8),
                timestamp_sec: 1_798_000_000 + block,
                base_fee_per_gas_wei: 10_000_000_000,
                next_base_fee_wei: 10_500_000_000,
                gas_limit: 36_000_000,
                gas_used: 18_000_000,
                static_topology: Arc::clone(&topo),
                quote_overlay: Arc::new(qo),
            }
        };

        let table_b1 =
            UnifiedEnumTable::from_block_snapshot(&mk_snap(100, 1_050), WETH, true).expect("b1");
        let table_b2 =
            UnifiedEnumTable::from_block_snapshot(&mk_snap(101, 950), WETH, true).expect("b2");

        // Same overlay facts applied twice -> identical admitted edges & disabled set
        let input_ov = FrameOverlayInput {
            active_quotes: vec![EdgeQuote::new(
                "d1a-e1",
                U256::from(1_000u64),
                U256::from(1_080u64),
            )],
            withdrawn_edge_ids: BTreeSet::from(["d1a-e3".to_string()]),
            ..Default::default()
        };
        let ov_stream_a = table_b1.build_frame_overlay(&input_ov).expect("ov a");
        let ov_stream_b = table_b1.build_frame_overlay(&input_ov).expect("ov b");
        assert_eq!(ov_stream_a.effective_disabled, ov_stream_b.effective_disabled);
        assert_eq!(ov_stream_a.active_quote_map, ov_stream_b.active_quote_map);
        assert!(ov_stream_a.is_blocked("d1a-e3"));

        // Cross-stream isolation: empty overlay on same table does NOT see stream A's withdrawn/active quotes!
        let ov_other_stream = table_b1
            .build_frame_overlay(&FrameOverlayInput::default())
            .expect("ov other");
        assert!(!ov_other_stream.is_blocked("d1a-e3"));

        // Cross-block isolation: block 101 downgrade (e1 = 0.95) does NOT leak block 100's +500 bps e1!
        let weth_b1 = table_b1.token_id(&WETH).expect("w1");
        let weth_b2 = table_b2.token_id(&WETH).expect("w2");
        let bs_b1 = UnifiedEnumKernel::enumerate(
            &table_b1,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
                funding_tokens: &[weth_b1],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: DEFAULT_UNIFIED_MAX_HOPS,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(DEFAULT_UNIFIED_RAW_SEARCH_CAP),
                threads: 2,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("bs b1");
        let bs_b2 = UnifiedEnumKernel::enumerate(
            &table_b2,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
                funding_tokens: &[weth_b2],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: DEFAULT_UNIFIED_MAX_HOPS,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(DEFAULT_UNIFIED_RAW_SEARCH_CAP),
                threads: 2,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("bs b2");
        assert!(bs_b1.cycles.iter().any(|c| c.edge_ids.contains(&"d1a-e1".to_string())));
        assert!(bs_b2.cycles.iter().all(|c| !c.edge_ids.contains(&"d1a-e1".to_string())));
        assert!(bs_b2.cycles.iter().any(|c| c.edge_ids.contains(&"d1a-e3".to_string())));
    }

    /// `D1-B` & `D1-C`: `unified::seeds::UnifiedSeedPlanner` is the sole seed-decision module,
    /// preserving ordered `(buy, sell)` BlockScan pairs (NOT forced down to a single edge!),
    /// enforcing dedup + conflict + validity rules, preserving overlay anchors & role masks, and
    /// executing ALL modes through THE SINGLE `closure.rs` search engine!
    #[test]
    fn d1_b_c_seeds_sole_decision_ordered_pairs_and_single_closure_engine_parity() {
        let mut base_quotes = HashMap::new();
        // Cycle 1: WETH -> USDC (p1, 1.03) -> DAI (p2, 1.03) -> WETH (p3, 1.00)
        base_quotes.insert("b1".into(), (U256::from(1_000u64), U256::from(1_030u64)));
        base_quotes.insert("s1".into(), (U256::from(1_000u64), U256::from(1_030u64)));
        base_quotes.insert("c1".into(), (U256::from(1_000u64), U256::from(1_000u64)));
        // Conflicting reverse leg sharing pool p1 (`USDC -> WETH`) -> pair `(b1, conflict_s)` MUST be rejected!
        base_quotes.insert("conflict-s".into(), (U256::from(1_000u64), U256::from(1_050u64)));
        // Independent Cycle 2 sharing `b1`: WETH -> USDC (p1, 1.03) -> USDT (p4, 1.02) -> WETH (p5, 1.00)
        base_quotes.insert("s2".into(), (U256::from(1_000u64), U256::from(1_020u64)));
        base_quotes.insert("c2".into(), (U256::from(1_000u64), U256::from(1_000u64)));

        let mut marks = BTreeMap::new();
        for t in [WETH, USDC, DAI, USDT] {
            marks.insert(t, TokenMarkRate::one());
        }
        let table = UnifiedEnumTable::build(UnifiedTableBuildInput {
            static_topology: None,
            edges: vec![
                mk_spec("b1", addr(0xc1), "p1", WETH, USDC, false, false, None),
                mk_spec("s1", addr(0xc2), "p2", USDC, DAI, false, false, None),
                mk_spec("c1", addr(0xc3), "p3", DAI, WETH, false, false, None),
                mk_spec("conflict-s", addr(0xc1), "p1", USDC, WETH, false, false, None),
                mk_spec("s2", addr(0xc4), "p4", USDC, USDT, false, false, None),
                mk_spec("c2", addr(0xc5), "p5", USDT, WETH, false, false, None),
            ],
            base_quotes,
            token_marks: marks,
            base_disabled_edge_ids: BTreeSet::new(),
            standby_edge_ids: BTreeSet::new(),
            public_quote_edge_ids: BTreeSet::new(),
            weth_address: WETH,
            hop_tokens_per_step: 0,
            allow_protocol_repeats: false,
            initial_hub_tokens: vec![WETH],
        })
        .expect("build");

        let weth_id = table.token_id(&WETH).expect("weth");
        let b1 = table.edge_slot("b1").expect("b1");
        let s1 = table.edge_slot("s1").expect("s1");
        let conflict_s = table.edge_slot("conflict-s").expect("conflict-s");
        let c1 = table.edge_slot("c1").expect("c1");

        // 1. `D1-B`: Explicit ordered pairs `(b1, s1)` + duplicate `(b1, s1)` + resource-conflicting
        //    `(b1, conflict_s)` + non-contiguous `(b1, c1)` -> ONLY `[(b1, s1)]` survives!
        let explicit_input = [(b1, s1), (b1, s1), (b1, conflict_s), (b1, c1)];
        let bs_query = UnifiedEnumQuery {
            mode: UnifiedEnumMode::BlockScan {
                signal_pairs: Some(&explicit_input),
            },
            funding_tokens: &[weth_id],
            funding_empty: false,
            min_spread_bps: 10.0,
            max_hops: DEFAULT_UNIFIED_MAX_HOPS,
            allow_repeated_pools: false,
            allow_repeated_tokens: false,
            allow_protocol_repeats: false,
            prefix_pruning_enabled: true,
            max_prefix_drawdown_bps: 500.0,
            max_results: Some(DEFAULT_UNIFIED_RAW_SEARCH_CAP),
            threads: 2,
            memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
            deadline_at_ms: f64::INFINITY,
            cancel_flag: None,
            clock: None,
        };
        let summary = UnifiedSeedPlanner::plan_summary(&table, &bs_query).expect("summary");
        assert_eq!(
            summary,
            SeedDecisionSummary::BlockScanExplicitPairs {
                ordered_pairs: vec![(b1, s1)],
            },
            "D1-B: seeds.rs must preserve ordered (buy, sell) pairs with exact dedup/conflict/validity checks"
        );

        // 2. Proves ordered `(b1, s1)` pair semantics are NOT downgraded to single edge `b1`:
        //    MUST emit ONLY Cycle 1 `[b1, s1, c1]`, NEVER Cycle 2 `[b1, s2, c2]`!
        let bs_res = UnifiedEnumKernel::enumerate(&table, bs_query).expect("bs ordered");
        assert!(bs_res.used_frozen_closure);
        assert_eq!(bs_res.stats.traversal, "unified-frozen-closure");
        assert_eq!(bs_res.cycles.len(), 1);
        assert_eq!(
            canonical_cycle_route_key(&bs_res.cycles[0].edge_ids),
            canonical_cycle_route_key(&["b1".into(), "s1".into(), "c1".into()])
        );

        // 3. `D1-B` + `D1-C`: Backrun OverlayAnchored summary & single-engine parity on Cycle 1!
        let ov = table
            .build_frame_overlay(&FrameOverlayInput {
                active_quotes: vec![EdgeQuote::new(
                    "s1",
                    U256::from(1_000u64),
                    U256::from(1_030u64),
                )],
                ..Default::default()
            })
            .expect("ov");
        let ov_query = UnifiedEnumQuery {
            mode: UnifiedEnumMode::OverlayAnchored {
                overlay: &ov,
                require_overlay_edge: true,
                required_role_mask: 1,
            },
            funding_tokens: &[weth_id],
            funding_empty: false,
            min_spread_bps: 10.0,
            max_hops: DEFAULT_UNIFIED_MAX_HOPS,
            allow_repeated_pools: false,
            allow_repeated_tokens: false,
            allow_protocol_repeats: false,
            prefix_pruning_enabled: true,
            max_prefix_drawdown_bps: 500.0,
            max_results: Some(DEFAULT_UNIFIED_RAW_SEARCH_CAP),
            threads: 2,
            memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
            deadline_at_ms: f64::INFINITY,
            cancel_flag: None,
            clock: None,
        };
        let ov_summary = UnifiedSeedPlanner::plan_summary(&table, &ov_query).expect("ov summary");
        assert_eq!(
            ov_summary,
            SeedDecisionSummary::OverlayAnchored {
                active_slots: vec![s1],
                disabled_slots: vec![],
                required_role_mask: 1,
                require_overlay_edge: true,
            }
        );
        let ov_res = UnifiedEnumKernel::enumerate(&table, ov_query).expect("ov enum");
        assert!(ov_res.used_frozen_closure);
        assert_eq!(ov_res.stats.traversal, "unified-frozen-closure");
        assert_eq!(ov_res.cycles.len(), 1);
        assert_eq!(
            canonical_cycle_route_key(&ov_res.cycles[0].edge_ids),
            canonical_cycle_route_key(&bs_res.cycles[0].edge_ids)
        );
    }

    /// `D1-D` + `P0-5`: Strict stage caps (`224` raw -> `112` 4-bucket round-robin -> `28` seats)
    /// proving raw search retains `> 112` candidates (`224`) across all 4 buckets (`2, 3, 4, 5-6`)
    /// BEFORE round-robin truncation to `112` and 28-seat selection with Incumbent Seat #1 +
    /// 2-hop(7) / 3-hop(5) floors!
    #[test]
    fn d1_d_p0_5_stage_caps_224_raw_to_112_bucketed_to_28_seats_no_premature_112_truncation() {
        assert_eq!(DEFAULT_UNIFIED_MAX_HOPS, 6);
        assert_eq!(DEFAULT_UNIFIED_RAW_SEARCH_CAP, 224);
        assert_eq!(DEFAULT_UNIFIED_SCAN_CAP, 112);
        assert_eq!(DEFAULT_UNIFIED_MAX_SEATS, 28);

        // Build 224 raw candidates: 140 2-hop + 30 3-hop + 30 4-hop + 24 5-6 hop!
        // If raw search had prematurely truncated at 112 before bucketing, 4-hop & 5-6 hop
        // candidates positioned after index 112 would be lost!
        let mut specs = Vec::new();
        let mut base_quotes = HashMap::new();
        let mut marks = BTreeMap::new();
        marks.insert(WETH, TokenMarkRate::one());
        marks.insert(USDC, TokenMarkRate::one());
        marks.insert(DAI, TokenMarkRate::one());
        marks.insert(USDT, TokenMarkRate::one());
        marks.insert(USDE, TokenMarkRate::one());
        marks.insert(SUSDE, TokenMarkRate::one());

        let mut raw_cycles: Vec<UnifiedEnumCycle> = Vec::with_capacity(DEFAULT_UNIFIED_RAW_SEARCH_CAP);
        let mut seq = 1u32;
        let mut next_edge = |tin: Address, tout: Address| -> (u32, String) {
            let slot = specs.len() as u32;
            let eid = format!("sc-{seq}");
            let pool = Address::from_slice(&[
                0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x05, (seq >> 16) as u8,
                (seq >> 8) as u8, seq as u8,
            ]);
            specs.push(mk_spec(
                &eid,
                pool,
                &format!("p-sc-{seq}"),
                tin,
                tout,
                false,
                false,
                Some(100.0),
            ));
            base_quotes.insert(
                eid.clone(),
                (
                    U256::from(1_000_000_000_000_000_000u128),
                    U256::from(1_010_000_000_000_000_000u128),
                ),
            );
            seq += 1;
            (slot, eid)
        };

        let hop_plan: [(usize, usize, f64); 4] = [
            (2, 140, 800.0),
            (3, 30, 700.0),
            (4, 30, 600.0),
            (5, 24, 500.0),
        ];
        for (hops, count, base_bps) in hop_plan {
            let chain: Vec<Address> = match hops {
                2 => vec![WETH, USDC, WETH],
                3 => vec![WETH, USDC, DAI, WETH],
                4 => vec![WETH, USDC, DAI, USDT, WETH],
                _ => vec![WETH, USDC, DAI, USDT, USDE, WETH],
            };
            for i in 0..count {
                let mut slots = Vec::with_capacity(hops);
                let mut eids = Vec::with_capacity(hops);
                for w in chain.windows(2) {
                    let (sl, eid) = next_edge(w[0], w[1]);
                    slots.push(sl);
                    eids.push(eid);
                }
                let bps = base_bps - i as f64;
                raw_cycles.push(UnifiedEnumCycle {
                    edge_slots: slots,
                    edge_ids: eids,
                    hops,
                    spread_num: BigUint::from(10_000u64 + bps as u64),
                    spread_den: BigUint::from(10_000u64),
                    spread_bps: bps,
                });
            }
        }
        assert_eq!(raw_cycles.len(), DEFAULT_UNIFIED_RAW_SEARCH_CAP);

        let table = UnifiedEnumTable::build(UnifiedTableBuildInput {
            static_topology: None,
            edges: specs,
            base_quotes,
            token_marks: marks,
            base_disabled_edge_ids: BTreeSet::new(),
            standby_edge_ids: BTreeSet::new(),
            public_quote_edge_ids: BTreeSet::new(),
            weth_address: WETH,
            hop_tokens_per_step: 0,
            allow_protocol_repeats: false,
            initial_hub_tokens: vec![WETH],
        })
        .expect("build stage cap table");

        // Pin the last 5-hop candidate as incumbent -> must be Seat #1!
        let inc = raw_cycles.last().expect("last").edge_ids.clone();
        let sel = UnifiedSeatSelector::select(&UnifiedSeatSelectionRequest {
            cycles: &raw_cycles,
            index: table.topology_index(),
            active_quotes: &HashMap::new(),
            base_quotes: table.base_quotes(),
            token_marks: table.base_marks(),
            extra_marks: &BTreeMap::new(),
            weth_address: WETH,
            disabled_edge_ids: &BTreeSet::new(),
            rejected_pool_instance_keys: &HashSet::new(),
            touched_instance_keys: &HashSet::new(),
            incumbent_route_edge_ids: Some(&inc),
            max_cycles: DEFAULT_UNIFIED_MAX_SEATS,
            distinct_scan_cap: DEFAULT_UNIFIED_SCAN_CAP,
            multi_cycle_packing_enabled: true,
            requested_fine_top_k: Some(DEFAULT_UNIFIED_MAX_SEATS),
            use_two_sided_capacity: false,
        });

        // 1. 4-bucket round-robin truncated 224 raw -> 112 bucketed preserving ALL 4 buckets!
        assert_eq!(sel.ranked_candidates.len(), DEFAULT_UNIFIED_SCAN_CAP);
        let b2 = sel.ranked_candidates.iter().filter(|c| c.hops == 2).count();
        let b3 = sel.ranked_candidates.iter().filter(|c| c.hops == 3).count();
        let b4 = sel.ranked_candidates.iter().filter(|c| c.hops == 4).count();
        let b56 = sel.ranked_candidates.iter().filter(|c| c.hops >= 5).count();
        assert!(b2 >= 24 && b3 >= 24 && b4 >= 24 && b56 == 24);

        // 2. 28 seats selected, Incumbent pinned at Seat #1, pure-spread 2-hop >= 12, 3-hop >= 5!
        assert_eq!(sel.finalized.selected_seats.len(), DEFAULT_UNIFIED_MAX_SEATS);
        assert_eq!(sel.finalized.incumbent_seat_index, Some(0));
        assert!(sel.contains_selected_route(&inc));
        let s2 = sel
            .finalized
            .selected_seats
            .iter()
            .filter(|s| s.hops == 2)
            .count();
        let s3 = sel
            .finalized
            .selected_seats
            .iter()
            .filter(|s| s.hops == 3)
            .count();
        assert!(s2 >= 12, "expected >= 12 pure-spread 2-hop seats, got {s2}");
        assert!(s3 >= 5, "expected >= 5 pure-spread 3-hop seats, got {s3}");
    }

    /// `D1-G`: True 2, 3, 4, 5, and 6 hop coverage separately verified for BOTH BlockScan (cold +
    /// explicit ordered pairs) AND OverlayAnchored under default `max_hops = 6`!
    #[test]
    fn d1_g_true_2_3_4_5_6_hop_coverage_blockscan_and_overlay_default_6_hops() {
        let t1 = addr(0xd1);
        let t2 = addr(0xd2);
        let t3 = addr(0xd3);
        let t4 = addr(0xd4);
        let t5 = addr(0xd5);
        // Shared root edge `r0: WETH -> t1` (1.03) + closing exits at hops 2, 3, 4, 5, 6!
        let specs = vec![
            mk_spec("r0", addr(0xe0), "pe0", WETH, t1, false, false, None),
            mk_spec("c2", addr(0xe1), "pe1", t1, WETH, false, false, None),
            mk_spec("s12", addr(0xe2), "pe2", t1, t2, false, false, None),
            mk_spec("c3", addr(0xe3), "pe3", t2, WETH, false, false, None),
            mk_spec("s23", addr(0xe4), "pe4", t2, t3, false, false, None),
            mk_spec("c4", addr(0xe5), "pe5", t3, WETH, false, false, None),
            mk_spec("s34", addr(0xe6), "pe6", t3, t4, false, false, None),
            mk_spec("c5", addr(0xe7), "pe7", t4, WETH, false, false, None),
            mk_spec("s45", addr(0xe8), "pe8", t4, t5, false, false, None),
            mk_spec("c6", addr(0xe9), "pe9", t5, WETH, false, false, None),
        ];
        let mut base_quotes = HashMap::new();
        for sp in &specs {
            let out = if sp.edge_id == "r0" { 1_030u64 } else { 1_005u64 };
            base_quotes.insert(sp.edge_id.clone(), (U256::from(1_000u64), U256::from(out)));
        }
        let mut marks = BTreeMap::new();
        for t in [WETH, t1, t2, t3, t4, t5] {
            marks.insert(t, TokenMarkRate::one());
        }
        let table = UnifiedEnumTable::build(UnifiedTableBuildInput {
            static_topology: None,
            edges: specs,
            base_quotes,
            token_marks: marks,
            base_disabled_edge_ids: BTreeSet::new(),
            standby_edge_ids: BTreeSet::new(),
            public_quote_edge_ids: BTreeSet::new(),
            weth_address: WETH,
            hop_tokens_per_step: 0,
            allow_protocol_repeats: false,
            initial_hub_tokens: vec![WETH],
        })
        .expect("build 2..6 hop table");
        let weth_id = table.token_id(&WETH).expect("weth");

        // 1. Cold BlockScan (max_hops = DEFAULT_UNIFIED_MAX_HOPS = 6) -> MUST hit ALL 5 hop lengths!
        let bs_cold = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: DEFAULT_UNIFIED_MAX_HOPS,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(DEFAULT_UNIFIED_RAW_SEARCH_CAP),
                threads: 2,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("cold 2..6");
        let cold_hops: BTreeSet<usize> = bs_cold.cycles.iter().map(|c| c.hops).collect();
        assert_eq!(
            cold_hops,
            BTreeSet::from([2, 3, 4, 5, 6]),
            "D1-G: Cold BlockScan must cover ALL hop counts 2, 3, 4, 5, 6"
        );

        // 2. Explicit ordered BlockScan pairs `(r0, c2)` and `(r0, s12)` -> MUST hit ALL 5 hop lengths!
        let r0_sl = table.edge_slot("r0").expect("r0");
        let c2_sl = table.edge_slot("c2").expect("c2");
        let s12_sl = table.edge_slot("s12").expect("s12");
        let bs_exp = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::BlockScan {
                    signal_pairs: Some(&[(r0_sl, c2_sl), (r0_sl, s12_sl)]),
                },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: DEFAULT_UNIFIED_MAX_HOPS,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(DEFAULT_UNIFIED_RAW_SEARCH_CAP),
                threads: 2,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("explicit 2..6");
        let exp_hops: BTreeSet<usize> = bs_exp.cycles.iter().map(|c| c.hops).collect();
        assert_eq!(
            exp_hops,
            BTreeSet::from([2, 3, 4, 5, 6]),
            "D1-G: Explicit ordered BlockScan pairs must cover ALL hop counts 2, 3, 4, 5, 6"
        );

        // 3. OverlayAnchored on `r0` -> MUST hit ALL 5 hop lengths!
        let ov = table
            .build_frame_overlay(&FrameOverlayInput {
                active_quotes: vec![EdgeQuote::new(
                    "r0",
                    U256::from(1_000u64),
                    U256::from(1_040u64),
                )],
                ..Default::default()
            })
            .expect("ov");
        let ov_res = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::OverlayAnchored {
                    overlay: &ov,
                    require_overlay_edge: true,
                    required_role_mask: 1,
                },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: DEFAULT_UNIFIED_MAX_HOPS,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(DEFAULT_UNIFIED_RAW_SEARCH_CAP),
                threads: 2,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("overlay 2..6");
        let ov_hops: BTreeSet<usize> = ov_res.cycles.iter().map(|c| c.hops).collect();
        assert_eq!(
            ov_hops,
            BTreeSet::from([2, 3, 4, 5, 6]),
            "D1-G: OverlayAnchored must cover ALL hop counts 2, 3, 4, 5, 6"
        );
    }

    /// Astra R2 Mandatory Regression (`P0-03`):
    /// Exact Astra counterexample: 6 independent-pool one-way edges
    /// `WETH -> A -> B -> C -> D -> E -> WETH` (each `100 -> 101`, no reverse edges; 3-hop
    /// reverse marks cover ONLY `WETH, E, D, C`, leaving `A` and `B` completely unvalued).
    /// Tests EVERY SINGLE ONE of the 6 edges individually as the SOLE active Overlay anchor
    /// (with both `prefix_pruning = false` and `true`) and asserts exact match (`101^6 / 100^6`,
    /// `615.20 bps`) against the brute-force oracle!
    #[test]
    fn astra_r2_p0_03_all_six_one_way_unvalued_overlay_anchors_match_exact_oracle() {
        let tok_a = addr(0x51);
        let tok_b = addr(0x52);
        let tok_c = addr(0x53);
        let tok_d = addr(0x54);
        let tok_e = addr(0x55);

        let edges = vec![
            mk_spec("ow-0-weth-a", addr(0x91), "pow1", WETH, tok_a, false, false, None),
            mk_spec("ow-1-a-b", addr(0x92), "pow2", tok_a, tok_b, false, false, None),
            mk_spec("ow-2-b-c", addr(0x93), "pow3", tok_b, tok_c, false, false, None),
            mk_spec("ow-3-c-d", addr(0x94), "pow4", tok_c, tok_d, false, false, None),
            mk_spec("ow-4-d-e", addr(0x95), "pow5", tok_d, tok_e, false, false, None),
            mk_spec("ow-5-e-weth", addr(0x96), "pow6", tok_e, WETH, false, false, None),
        ];
        let mut base_quotes = HashMap::new();
        for e in &edges {
            base_quotes.insert(e.edge_id.clone(), (U256::from(100u64), U256::from(101u64)));
        }
        // 3-hop reverse marks from WETH cover ONLY E, D, C — deliberately leaving A and B unvalued!
        let mut marks = BTreeMap::new();
        marks.insert(WETH, TokenMarkRate::one());
        marks.insert(
            tok_e,
            TokenMarkRate {
                num: BigUint::from(101u64),
                den: BigUint::from(100u64),
            },
        );
        marks.insert(
            tok_d,
            TokenMarkRate {
                num: BigUint::from(10_201u64),
                den: BigUint::from(10_000u64),
            },
        );
        marks.insert(
            tok_c,
            TokenMarkRate {
                num: BigUint::from(1_030_301u64),
                den: BigUint::from(1_000_000u64),
            },
        );

        let table = UnifiedEnumTable::build(UnifiedTableBuildInput {
            static_topology: None,
            edges: edges.clone(),
            base_quotes: base_quotes.clone(),
            token_marks: marks,
            base_disabled_edge_ids: BTreeSet::new(),
            standby_edge_ids: BTreeSet::new(),
            public_quote_edge_ids: BTreeSet::new(),
            weth_address: WETH,
            hop_tokens_per_step: 0,
            allow_protocol_repeats: false,
            initial_hub_tokens: vec![WETH],
        })
        .expect("build 6-hop one-way unvalued table");

        let weth_id = table.token_id(&WETH).expect("weth");
        let oracle = brute_force_table_cycles(&edges, &base_quotes, WETH, 10, 6, false);
        assert_eq!(oracle.len(), 1, "oracle must contain the exact 6-hop cycle");

        let expected_num = BigUint::from(101u64).pow(6);
        let expected_den = BigUint::from(100u64).pow(6);
        let expected_bps = 615.20150601_f64;

        // Test EVERY SINGLE ONE of the 6 edges individually as the SOLE active Overlay anchor!
        for edge in &edges {
            let ov = table
                .build_frame_overlay(&FrameOverlayInput {
                    active_quotes: vec![EdgeQuote::new(
                        &edge.edge_id,
                        U256::from(100u64),
                        U256::from(101u64),
                    )],
                    ..Default::default()
                })
                .expect("build single-anchor overlay");
            assert_eq!(
                ov.admitted_edges.len(),
                1,
                "P0-03 FAIL: sole active anchor {} MUST be admitted (not DroppedUnvalued!)",
                edge.edge_id
            );
            let adm = ov
                .admitted_edge(&edge.edge_id)
                .expect("admitted anchor present");
            assert!(
                (adm.quote_float - 1.01).abs() < 1e-12,
                "anchor {} must carry exact quote_float 1.01",
                edge.edge_id
            );
            assert!(
                ov.enum_table_facts.iter().any(|f| {
                    f.edge_id == edge.edge_id
                        && f.status == mev_contracts::RecordedEnumTableStatus::Admitted
                }),
                "anchor {} must record Admitted in enum_table_facts",
                edge.edge_id
            );

            for prefix_pruning_enabled in [false, true] {
                let res = UnifiedEnumKernel::enumerate(
                    &table,
                    UnifiedEnumQuery {
                        mode: UnifiedEnumMode::OverlayAnchored {
                            overlay: &ov,
                            require_overlay_edge: true,
                            required_role_mask: 1,
                        },
                        funding_tokens: &[weth_id],
                        funding_empty: false,
                        min_spread_bps: 10.0,
                        max_hops: 6,
                        allow_repeated_pools: false,
                        allow_repeated_tokens: false,
                        allow_protocol_repeats: false,
                        prefix_pruning_enabled,
                        max_prefix_drawdown_bps: 500.0,
                        max_results: Some(112),
                        threads: 2,
                        memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                        deadline_at_ms: f64::INFINITY,
                        cancel_flag: None,
                        clock: None,
                    },
                )
                .expect("enumerate single active overlay anchor");

                let got: HashSet<String> = res
                    .cycles
                    .iter()
                    .map(|c| canonical_cycle_route_key(&c.edge_ids))
                    .collect();
                assert_eq!(
                    got, oracle,
                    "P0-03 FAIL for sole active anchor={} (prefix_pruning={prefix_pruning_enabled}): must match brute-force oracle",
                    edge.edge_id
                );
                let cyc = &res.cycles[0];
                assert_eq!(cyc.hops, 6);
                assert_eq!(
                    &cyc.spread_num * &expected_den,
                    &expected_num * &cyc.spread_den,
                    "P0-03 FAIL: anchor={} must match exact 101^6 / 100^6 ratio",
                    edge.edge_id
                );
                assert!(
                    (cyc.spread_bps - expected_bps).abs() < 1e-4,
                    "P0-03 FAIL: anchor={} expected ~{expected_bps} bps, got {}",
                    edge.edge_id,
                    cyc.spread_bps
                );
            }
        }

        // Bonus P0-03 guard: verify unvalued active overlays do NOT fabricate `val_float = 1.0`
        // and get falsely pruned by prefix-pruning when valued legs have `val < 1.0`!
        let tok_u = addr(0x5a);
        let tok_v = addr(0x5b);
        let pp_edges = vec![
            mk_spec("pp-0", addr(0x9a), "ppp0", WETH, tok_u, false, false, None),
            mk_spec("pp-1", addr(0x9b), "ppp1", tok_u, tok_v, false, false, None),
            mk_spec("pp-2", addr(0x9c), "ppp2", tok_v, WETH, false, false, None),
        ];
        let mut pp_base = HashMap::new();
        pp_base.insert("pp-0".into(), (U256::from(1_000u64), U256::from(1_000u64)));
        pp_base.insert("pp-1".into(), (U256::from(1_000u64), U256::from(1_000u64)));
        // Valued leg `pp-2` has val_float = 0.99 < 1.0; profit comes from unvalued active overlays!
        pp_base.insert("pp-2".into(), (U256::from(1_000u64), U256::from(990u64)));
        let mut pp_marks = BTreeMap::new();
        pp_marks.insert(WETH, TokenMarkRate::one());
        pp_marks.insert(tok_v, TokenMarkRate::one());
        // tok_u is deliberately UNVALUED!
        let pp_table = UnifiedEnumTable::build(UnifiedTableBuildInput {
            static_topology: None,
            edges: pp_edges,
            base_quotes: pp_base,
            token_marks: pp_marks,
            base_disabled_edge_ids: BTreeSet::new(),
            standby_edge_ids: BTreeSet::new(),
            public_quote_edge_ids: BTreeSet::new(),
            weth_address: WETH,
            hop_tokens_per_step: 0,
            allow_protocol_repeats: false,
            initial_hub_tokens: vec![WETH],
        })
        .expect("build pp table");
        let pp_weth = pp_table.token_id(&WETH).expect("weth");
        let pp_ov = pp_table
            .build_frame_overlay(&FrameOverlayInput {
                active_quotes: vec![
                    EdgeQuote::new("pp-0", U256::from(1_000u64), U256::from(1_100u64)),
                    EdgeQuote::new("pp-1", U256::from(1_000u64), U256::from(1_000u64)),
                ],
                ..Default::default()
            })
            .expect("pp ov");
        let pp_res = UnifiedEnumKernel::enumerate(
            &pp_table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::OverlayAnchored {
                    overlay: &pp_ov,
                    require_overlay_edge: true,
                    required_role_mask: 1,
                },
                funding_tokens: &[pp_weth],
                funding_empty: false,
                min_spread_bps: 100.0,
                max_hops: 6,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(112),
                threads: 1,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("pp enum");
        assert_eq!(
            pp_res.cycles.len(),
            1,
            "P0-03: unvalued active overlays carrying profit over a 0.99 valued leg must NEVER be falsely pruned by prefix pruning!"
        );
        assert!((pp_res.cycles[0].spread_bps - 890.0).abs() < 1e-3);
    }

    /// Astra R2 Mandatory Regression (`P0-05`):
    /// (a) Large distinct invalid explicit signal-pair vector with tight `memory_limit_bytes`
    ///     MUST immediately abort with `MemoryLimitHit` (charging `seen` BEFORE validity checks!).
    /// (b) ColdBlockScanPairCursor with tight `memory_limit_bytes` MUST account for `hub_ranked`,
    ///     `hub_frontiers`, and full pre-allocated `4 * size_of::<HubPairHeapNode>()` heap capacity
    ///     AND maintain monotonic high-water accounting (NEVER subtracting on `pop()`/`clear()`).
    #[test]
    fn astra_r2_p0_05_complete_memory_limit_accounting_explicit_invalid_and_cold_cursor() {
        // Build a 200-hub graph: for each hub i, WETH -> H_i -> T_i -> WETH (1.02 each)
        // so all 200 hubs enter `hub_ranked` and `hub_frontiers`.
        let num_hubs = 200usize;
        let mut edges = Vec::with_capacity(num_hubs * 3);
        let mut base_quotes = HashMap::with_capacity(num_hubs * 3);
        let mut marks = BTreeMap::new();
        marks.insert(WETH, TokenMarkRate::one());
        let mut seq = 1u32;
        for i in 0..num_hubs {
            let hi = Address::from_slice(&[
                0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x31, 0, (i >> 8) as u8, i as u8,
            ]);
            let ti = Address::from_slice(&[
                0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x32, 0, (i >> 8) as u8, i as u8,
            ]);
            marks.insert(hi, TokenMarkRate::one());
            marks.insert(ti, TokenMarkRate::one());
            for (suffix, f, t) in [("a", WETH, hi), ("b", hi, ti), ("c", ti, WETH)] {
                let p = Address::from_slice(&[
                    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x33, 0, (seq >> 8) as u8,
                    seq as u8,
                ]);
                seq += 1;
                let eid = format!("mh-{i}-{suffix}");
                edges.push(mk_spec(&eid, p, &format!("pmh-{seq}"), f, t, false, false, None));
                base_quotes.insert(eid, (U256::from(1_000u64), U256::from(1_020u64)));
            }
        }
        let table = UnifiedEnumTable::build(UnifiedTableBuildInput {
            static_topology: None,
            edges,
            base_quotes,
            token_marks: marks,
            base_disabled_edge_ids: BTreeSet::new(),
            standby_edge_ids: BTreeSet::new(),
            public_quote_edge_ids: BTreeSet::new(),
            weth_address: WETH,
            hop_tokens_per_step: 0,
            allow_protocol_repeats: false,
            initial_hub_tokens: vec![WETH],
        })
        .expect("build multi-hub table");
        let weth_id = table.token_id(&WETH).expect("weth");

        // (a1) 200,000 distinct out-of-bounds invalid explicit pairs with tight 8 KiB budget
        // MUST immediately abort with `MemoryLimitHit`!
        let invalid_pairs: Vec<(u32, u32)> = (0..200_000u32)
            .map(|i| (100_000 + i, 500_000 + i))
            .collect();
        let inv_res = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::BlockScan {
                    signal_pairs: Some(&invalid_pairs),
                },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 6,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: false,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(112),
                threads: 1,
                memory_limit_bytes: 8_192.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("invalid pairs enum");
        assert!(
            inv_res.memory_limit_hit && inv_res.stats.phase == "memory_limit",
            "P0-05(a) FAIL: distinct invalid explicit pairs MUST abort with MemoryLimitHit, got phase={} mem_hit={}",
            inv_res.stats.phase,
            inv_res.memory_limit_hit
        );

        // (a2) Also verify live-slot-but-disconnected distinct explicit pairs abort with MemoryLimitHit!
        let mut disconnected_pairs = Vec::with_capacity(2_000);
        for a in 0..50u32 {
            for b in 0..40u32 {
                if a != b {
                    disconnected_pairs.push((a * 3, b * 3));
                }
            }
        }
        let disc_res = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::BlockScan {
                    signal_pairs: Some(&disconnected_pairs),
                },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 6,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: false,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(112),
                threads: 1,
                memory_limit_bytes: 4_096.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("disconnected pairs enum");
        assert!(
            disc_res.memory_limit_hit && disc_res.stats.phase == "memory_limit",
            "P0-05(a2) FAIL: disconnected distinct explicit pairs MUST abort with MemoryLimitHit"
        );

        // (b1) Cold cursor with tiny 2 KiB budget (smaller than `hub_ranked` for 200+ hubs!)
        // MUST abort cleanly with `MemoryLimitHit` during `hub_ranked` build!
        let cold_tiny = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 6,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: false,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(112),
                threads: 1,
                memory_limit_bytes: 2_048.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("cold tiny enum");
        assert!(
            cold_tiny.memory_limit_hit && cold_tiny.stats.phase == "memory_limit",
            "P0-05(b1) FAIL: cold cursor MUST pre-charge hub_ranked and abort at 2 KiB budget"
        );

        // (b2) Cold cursor with 18 KiB budget: would have passed old 1-node-per-hub accounting
        // (401 hubs * 40B = 16,040B < 18 KiB), MUST NOW abort when charging full `hub_ranked` +
        // `hub_frontiers` + `4 * size_of::<HubPairHeapNode>()` pre-allocated capacity!
        let cold_mid = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
                funding_tokens: &[weth_id],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 6,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: false,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(112),
                threads: 1,
                memory_limit_bytes: 18_000.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("cold mid enum");
        assert!(
            cold_mid.memory_limit_hit && cold_mid.stats.phase == "memory_limit",
            "P0-05(b2) FAIL: cold cursor MUST charge full 4-node pre-allocated heap capacity & hub_ranked"
        );

        // (b3) Monotonic high-water check: poll cold cursor across batches and verify
        // `mem_used_bytes()` NEVER decreases on `pop()`/`clear()` and NEVER exceeds `mem_limit`!
        let (_, closure) = table.ensure_closure_for_query(false, false).expect("closure");
        let guard = table.session().read().expect("read session");
        let cold_query = UnifiedEnumQuery {
            mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
            funding_tokens: &[weth_id],
            funding_empty: false,
            min_spread_bps: 10.0,
            max_hops: 6,
            allow_repeated_pools: false,
            allow_repeated_tokens: false,
            allow_protocol_repeats: false,
            prefix_pruning_enabled: false,
            max_prefix_drawdown_bps: 500.0,
            max_results: Some(112),
            threads: 1,
            memory_limit_bytes: 2.0 * 1024.0 * 1024.0,
            deadline_at_ms: f64::INFINITY,
            cancel_flag: None,
            clock: None,
        };
        let mut cursor = match UnifiedSeedPlanner::plan(&guard, &closure, &cold_query, 2 * 1024 * 1024) {
            SeedDecisionOutcome::Ready(UnifiedSeedPlan::BlockScanColdStream(c)) => c,
            _ => panic!("expected cold stream cursor"),
        };
        let mut prev_mem = cursor.mem_used_bytes();
        assert!(
            prev_mem > 40_000,
            "expected >40 KiB initial charged capacity for 400+ hubs, got {prev_mem}"
        );
        loop {
            match cursor.next_batch(&closure, 16, 0.0, &cold_query) {
                seeds::ColdCursorBatch::Batch(_) => {
                    let cur_mem = cursor.mem_used_bytes();
                    assert!(
                        cur_mem >= prev_mem,
                        "P0-05(b3) FAIL: mem_used_bytes must be monotonic (never subtract on pop/clear): {cur_mem} < {prev_mem}"
                    );
                    assert!(cur_mem <= 2 * 1024 * 1024);
                    prev_mem = cur_mem;
                }
                seeds::ColdCursorBatch::Exhausted => break,
                _ => panic!("unexpected abort under 2 MiB budget"),
            }
        }
    }

    /// Astra R2 Mandatory Regression (`P0-06`):
    /// Exact Astra concurrency scenario: spawn two barrier-synchronized threads T1 (disables slot A)
    /// and T2 (disables slot B + downgrades slot C) against the same `UnifiedEnumTable` /
    /// `JointSessionState` starting at `generation == 10` across repeated iterations -> final
    /// `EffectiveClosureState.disabled_slots` MUST ALWAYS contain BOTH A and B (ZERO lost updates),
    /// generation MUST advance monotonically (`10 -> 11 -> 12`), and stale CAS MUST be rejected!
    #[test]
    fn astra_r2_p0_06_atomic_concurrent_self_heal_merge_zero_lost_updates() {
        let tok_x = addr(0x7a);
        let tok_y = addr(0x7b);
        let build_table = || {
            let mut edges = vec![
                mk_spec("slot-a", addr(0xb1), "pb1", WETH, tok_x, false, false, None),
                mk_spec("slot-b", addr(0xb2), "pb2", WETH, tok_x, false, false, None),
                mk_spec("slot-c", addr(0xb3), "pb3", WETH, tok_x, false, false, None),
                mk_spec("back-x", addr(0xb4), "pb4", tok_x, WETH, false, false, None),
            ];
            let mut base_quotes = HashMap::new();
            for e in &edges {
                base_quotes.insert(e.edge_id.clone(), (U256::from(1_000u64), U256::from(1_050u64)));
            }
            // 9 auxiliary edges to cleanly advance generation 1 -> 10 before racing T1 & T2!
            for k in 0..9u8 {
                let eid = format!("aux-{k}");
                let p = addr(0xc0 + k);
                edges.push(mk_spec(&eid, p, &format!("paux-{k}"), WETH, tok_y, false, false, None));
                base_quotes.insert(eid, (U256::from(1_000u64), U256::from(1_020u64)));
            }
            edges.push(mk_spec("back-y", addr(0xcf), "pby", tok_y, WETH, false, false, None));
            base_quotes.insert("back-y".into(), (U256::from(1_000u64), U256::from(1_020u64)));

            let mut marks = BTreeMap::new();
            marks.insert(WETH, TokenMarkRate::one());
            marks.insert(tok_x, TokenMarkRate::one());
            marks.insert(tok_y, TokenMarkRate::one());

            Arc::new(
                UnifiedEnumTable::build(UnifiedTableBuildInput {
                    static_topology: None,
                    edges,
                    base_quotes,
                    token_marks: marks,
                    base_disabled_edge_ids: BTreeSet::new(),
                    standby_edge_ids: BTreeSet::new(),
                    public_quote_edge_ids: BTreeSet::new(),
                    weth_address: WETH,
                    hop_tokens_per_step: 0,
                    allow_protocol_repeats: false,
                    initial_hub_tokens: vec![WETH],
                })
                .expect("build p0-06 race table"),
            )
        };

        for iter in 0..24usize {
            let table = build_table();
            // Advance generation from 1 -> 10 (Astra exact starting generation!).
            for k in 0..9u8 {
                let mut dis = BTreeSet::new();
                dis.insert(format!("aux-{k}"));
                assert!(table.refresh_upper_bounds_on_bulk_pool(&dis, &HashMap::new()));
            }
            let gen10 = table.load_effective_state().expect("gen 10 state");
            assert_eq!(gen10.generation, 10, "setup must start at exact generation 10");

            let slot_a = table.edge_slot("slot-a").expect("slot-a");
            let slot_b = table.edge_slot("slot-b").expect("slot-b");
            let slot_c = table.edge_slot("slot-c").expect("slot-c");

            let barrier = Arc::new(std::sync::Barrier::new(2));
            let t1_table = Arc::clone(&table);
            let t1_bar = Arc::clone(&barrier);
            let t2_table = Arc::clone(&table);
            let t2_bar = Arc::clone(&barrier);

            let h1 = std::thread::spawn(move || {
                t1_bar.wait();
                if iter % 2 == 0 {
                    let mut dis = BTreeSet::new();
                    dis.insert("slot-a".to_string());
                    t1_table.refresh_upper_bounds_on_bulk_pool(&dis, &HashMap::new())
                } else {
                    let guard = t1_table.session().read().expect("read session");
                    let mut dis = HashSet::new();
                    dis.insert(slot_a);
                    guard.refresh_frozen_closure_with_self_heal(&dis, &HashMap::new())
                }
            });
            let h2 = std::thread::spawn(move || {
                t2_bar.wait();
                let mut dis = BTreeSet::new();
                dis.insert("slot-b".to_string());
                let mut down = HashMap::new();
                down.insert(
                    "slot-c".to_string(),
                    (U256::from(1_000u64), U256::from(1_005u64)),
                );
                t2_table.refresh_upper_bounds_on_bulk_pool(&dis, &down)
            });

            assert!(h1.join().expect("T1 join"), "iter {iter}: T1 must succeed");
            assert!(h2.join().expect("T2 join"), "iter {iter}: T2 must succeed");

            let eff_table = table.load_effective_state().expect("final table state");
            let eff_session = table
                .session()
                .read()
                .expect("read session")
                .load_effective_state()
                .expect("final session state");
            assert!(
                Arc::ptr_eq(&eff_table, &eff_session),
                "iter {iter}: single authoritative EffectiveClosureState must match"
            );
            assert_eq!(
                eff_table.generation, 12,
                "iter {iter}: concurrent T1+T2 from gen 10 MUST produce gen 12 (zero overwritten generation!)"
            );
            assert!(
                eff_table.disabled_slots.contains(&slot_a),
                "iter {iter}: P0-06 FAIL — slot A update LOST!"
            );
            assert!(
                eff_table.disabled_slots.contains(&slot_b),
                "iter {iter}: P0-06 FAIL — slot B update LOST!"
            );
            assert!(
                eff_table.patched_quotes.contains_key(&slot_c),
                "iter {iter}: P0-06 FAIL — slot C downgrade LOST!"
            );
            let cl = table.load_closure().expect("closure");
            assert!(cl.is_slot_disabled(slot_a));
            assert!(cl.is_slot_disabled(slot_b));
            assert!(cl.patched_quote(slot_c).is_some());
        }

        // Direct identity-CAS rejection test: a stale expected handle (`gen 1`) MUST NOT overwrite `gen 2`!
        let table = build_table();
        let guard = table.session().read().expect("read session");
        let stale_arc = guard.load_effective_state_arc();
        let slot_a = table.edge_slot("slot-a").expect("slot-a");
        let mut dis_a = HashSet::new();
        dis_a.insert(slot_a);
        assert!(guard.refresh_frozen_closure_with_self_heal(&dis_a, &HashMap::new()));
        let latest = guard.load_effective_state().expect("gen 2");
        assert_eq!(latest.generation, 2);
        let stale_replacement = Arc::new(crate::closure::EffectiveClosureState::new(
            2,
            table.base_revision(),
            Arc::clone(&latest.closure_two_pool_core),
            Arc::new(crate::joint_dfs::FxHashSet::default()),
            Arc::new(crate::joint_dfs::FxHashMap::default()),
        ));
        assert!(
            !guard.compare_and_swap_effective_state(&stale_arc, stale_replacement),
            "P0-06 FAIL: stale generation CAS MUST be rejected!"
        );
        let after = guard.load_effective_state().expect("still gen 2");
        assert!(
            after.disabled_slots.contains(&slot_a),
            "P0-06 FAIL: rejected stale CAS must preserve slot A"
        );
    }

    /// Astra R2 Mandatory Regression (`N02`):
    /// Exact Astra counterexample: 4 independent pools, 2 tokens
    /// `A -P1-> B -P2-> A -P3-> B -P4-> A`, each rate `1.003` (`1000 -> 1003`),
    /// `allow_repeated_tokens = true`, `allow_repeated_pools = false`, `max_hops = 6`,
    /// `min_spread_bps = 100`, `prefix_pruning = false`:
    /// - 2-hop = `60.09 bps < 100` (must NOT prematurely prune the extendable seed!)
    /// - 4-hop = `120.541081 bps > 100` -> cold-start BlockScan MUST find the 4-hop cycle!
    ///
    /// Also verifies 6-hop extendable (`1.002^6 = 120.60 bps > 100`) and protocol-repeat extension!
    #[test]
    fn astra_r2_n02_cold_blockscan_does_not_prune_extendable_2hop_seed_4hop_and_6hop() {
        let tok_a = WETH;
        let tok_b = addr(0x88);

        let edges = vec![
            mk_spec("p1-ab", addr(0xd1), "pool1", tok_a, tok_b, false, false, None),
            mk_spec("p2-ba", addr(0xd2), "pool2", tok_b, tok_a, false, false, None),
            mk_spec("p3-ab", addr(0xd3), "pool3", tok_a, tok_b, false, false, None),
            mk_spec("p4-ba", addr(0xd4), "pool4", tok_b, tok_a, false, false, None),
        ];
        let mut base_quotes = HashMap::new();
        for e in &edges {
            base_quotes.insert(e.edge_id.clone(), (U256::from(1_000u64), U256::from(1_003u64)));
        }
        let mut marks = BTreeMap::new();
        marks.insert(tok_a, TokenMarkRate::one());
        marks.insert(tok_b, TokenMarkRate::one());

        let table = UnifiedEnumTable::build(UnifiedTableBuildInput {
            static_topology: None,
            edges,
            base_quotes,
            token_marks: marks,
            base_disabled_edge_ids: BTreeSet::new(),
            standby_edge_ids: BTreeSet::new(),
            public_quote_edge_ids: BTreeSet::new(),
            weth_address: WETH,
            hop_tokens_per_step: 0,
            allow_protocol_repeats: false,
            initial_hub_tokens: vec![WETH],
        })
        .expect("build N02 4-pool table");
        let a_id = table.token_id(&tok_a).expect("tok_a");

        let res = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
                funding_tokens: &[a_id],
                funding_empty: false,
                min_spread_bps: 100.0,
                max_hops: 6,
                allow_repeated_pools: false,
                allow_repeated_tokens: true,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: false,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(112),
                threads: 2,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("N02 cold blockscan");

        assert!(
            !res.cycles.is_empty(),
            "N02 FAIL: cold-start BlockScan MUST find the 4-hop cycle A-P1->B-P2->A-P3->B-P4->A (120.54 bps > 100 bps)!"
        );
        assert!(
            res.cycles.iter().all(|c| c.hops == 4),
            "only 4-hop cycles exceed 100 bps (2-hop is 60.09 bps < 100)"
        );
        let c4 = &res.cycles[0];
        let expected_num = BigUint::from(1_003u64).pow(4);
        let expected_den = BigUint::from(1_000u64).pow(4);
        assert_eq!(
            &c4.spread_num * &expected_den,
            &expected_num * &c4.spread_den,
            "N02 FAIL: exact 4-hop ratio must equal 1003^4 / 1000^4"
        );
        assert!(
            (c4.spread_bps - 120.541081).abs() < 1e-4,
            "expected ~120.541081 bps, got {}",
            c4.spread_bps
        );
        let unique_edges: HashSet<&str> = c4.edge_ids.iter().map(String::as_str).collect();
        assert_eq!(unique_edges.len(), 4, "all 4 pools must be distinct");

        // Bonus N02 check: 6 independent pools between A and B at rate 1.002 each
        // (2-hop = 40.04 bps < 100, 4-hop = 80.24 bps < 100, 6-hop = 120.60 bps > 100)!
        let edges6 = vec![
            mk_spec("s1-ab", addr(0xe1), "sp1", tok_a, tok_b, false, false, None),
            mk_spec("s2-ba", addr(0xe2), "sp2", tok_b, tok_a, false, false, None),
            mk_spec("s3-ab", addr(0xe3), "sp3", tok_a, tok_b, false, false, None),
            mk_spec("s4-ba", addr(0xe4), "sp4", tok_b, tok_a, false, false, None),
            mk_spec("s5-ab", addr(0xe5), "sp5", tok_a, tok_b, false, false, None),
            mk_spec("s6-ba", addr(0xe6), "sp6", tok_b, tok_a, false, false, None),
        ];
        let mut quotes6 = HashMap::new();
        for e in &edges6 {
            quotes6.insert(e.edge_id.clone(), (U256::from(1_000u64), U256::from(1_002u64)));
        }
        let mut marks6 = BTreeMap::new();
        marks6.insert(tok_a, TokenMarkRate::one());
        marks6.insert(tok_b, TokenMarkRate::one());
        let table6 = UnifiedEnumTable::build(UnifiedTableBuildInput {
            static_topology: None,
            edges: edges6,
            base_quotes: quotes6,
            token_marks: marks6,
            base_disabled_edge_ids: BTreeSet::new(),
            standby_edge_ids: BTreeSet::new(),
            public_quote_edge_ids: BTreeSet::new(),
            weth_address: WETH,
            hop_tokens_per_step: 0,
            allow_protocol_repeats: false,
            initial_hub_tokens: vec![WETH],
        })
        .expect("build 6-pool table");
        let a6_id = table6.token_id(&tok_a).expect("tok_a");
        let res6 = UnifiedEnumKernel::enumerate(
            &table6,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
                funding_tokens: &[a6_id],
                funding_empty: false,
                min_spread_bps: 100.0,
                max_hops: 6,
                allow_repeated_pools: false,
                allow_repeated_tokens: true,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: false,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(112),
                threads: 2,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("N02 6-hop cold blockscan");
        assert!(
            res6.cycles.iter().any(|c| c.hops == 6),
            "N02 bonus FAIL: cold-start BlockScan must also find the 6-hop cycle (120.60 bps > 100)"
        );

        // Bonus N02 check #2: `allow_protocol_repeats = true, allow_repeated_tokens = false`
        // 4-hop ERC-4626 protocol-repeat cycle `A -P1(proto)-> B -P2(proto)-> A -P3-> C -P4-> A`
        // (each 1.003: 2-hop = 60.09 bps < 100, 4-hop = 120.54 bps > 100)!
        let tok_c = addr(0x89);
        let edges_proto = vec![
            mk_spec("pr1-ab", addr(0xf1), "prp1", tok_a, tok_b, true, false, None),
            mk_spec("pr2-ba", addr(0xf2), "prp2", tok_b, tok_a, true, false, None),
            mk_spec("pr3-ac", addr(0xf3), "prp3", tok_a, tok_c, false, false, None),
            mk_spec("pr4-ca", addr(0xf4), "prp4", tok_c, tok_a, false, false, None),
        ];
        let mut quotes_proto = HashMap::new();
        for e in &edges_proto {
            quotes_proto.insert(e.edge_id.clone(), (U256::from(1_000u64), U256::from(1_003u64)));
        }
        let mut marks_proto = BTreeMap::new();
        marks_proto.insert(tok_a, TokenMarkRate::one());
        marks_proto.insert(tok_b, TokenMarkRate::one());
        marks_proto.insert(tok_c, TokenMarkRate::one());
        let table_proto = UnifiedEnumTable::build(UnifiedTableBuildInput {
            static_topology: None,
            edges: edges_proto,
            base_quotes: quotes_proto,
            token_marks: marks_proto,
            base_disabled_edge_ids: BTreeSet::new(),
            standby_edge_ids: BTreeSet::new(),
            public_quote_edge_ids: BTreeSet::new(),
            weth_address: WETH,
            hop_tokens_per_step: 0,
            allow_protocol_repeats: true,
            initial_hub_tokens: vec![WETH],
        })
        .expect("build proto N02 table");
        let ap_id = table_proto.token_id(&tok_a).expect("tok_a");
        let res_proto = UnifiedEnumKernel::enumerate(
            &table_proto,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
                funding_tokens: &[ap_id],
                funding_empty: false,
                min_spread_bps: 100.0,
                max_hops: 6,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: true,
                prefix_pruning_enabled: false,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(112),
                threads: 2,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("N02 proto cold blockscan");
        assert!(
            res_proto.cycles.iter().any(|c| c.hops == 4),
            "N02 proto FAIL: cold-start BlockScan must find 4-hop ERC-4626 protocol-repeat cycle (120.54 bps > 100)"
        );
    }

    /// Astra R3 Residual Regression (`P0-05`):
    /// Exact 9-in x 2-out hub counterexample proving `ColdBlockScanPairCursor::next_batch()`
    /// can NEVER double-spend the remaining memory budget between the live output `Vec`
    /// (`out.capacity() * size_of::<SpanSignalPairSeed>()`) and hub `BinaryHeap` growth (`4 -> 8`)!
    #[test]
    fn astra_r3_p0_05_cold_cursor_9in_2out_hub_no_out_and_heap_double_spend() {
        let hub_m = addr(0x01);
        let in_tokens: Vec<Address> = (0..9u8).map(|i| addr(0x10 + i)).collect();
        let out_tokens: Vec<Address> = (0..2u8).map(|j| addr(0x30 + j)).collect();

        let mut edges = Vec::new();
        let mut quotes = HashMap::new();
        let mut marks = BTreeMap::new();
        marks.insert(hub_m, TokenMarkRate::one());
        for &t in in_tokens.iter().chain(out_tokens.iter()) {
            marks.insert(t, TokenMarkRate::one());
        }

        // 9 incoming edges `u_i -> M` with tight descending spacing (1.0600 .. 1.0592)
        // and 2 outgoing edges `M -> v_j` with wide spacing (1.060, 1.050) so pops strictly
        // process `(0,0), (1,0), (2,0), (3,0)` before `(0,1)`, forcing hub heap growth `4 -> 8`
        // (+4 * 24B = +96B) while `out` is simultaneously live with capacity >= 4!
        let mut pool_id = 1u64;
        let next_pool = |id: &mut u64| -> (Address, String) {
            let cur = *id;
            *id += 1;
            let mut b = [0u8; 20];
            b[12..20].copy_from_slice(&cur.to_be_bytes());
            (Address::from(b), format!("p9x2-{cur}"))
        };

        for (i, &u) in in_tokens.iter().enumerate() {
            let (paddr, pkey) = next_pool(&mut pool_id);
            let eid = format!("e-in-{i}");
            edges.push(mk_spec(&eid, paddr, &pkey, u, hub_m, false, false, None));
            quotes.insert(
                eid,
                (U256::from(10_000u64), U256::from(10_600u64 - i as u64)),
            );
        }
        for (j, &v) in out_tokens.iter().enumerate() {
            let (paddr, pkey) = next_pool(&mut pool_id);
            let eid = format!("e-out-{j}");
            edges.push(mk_spec(&eid, paddr, &pkey, hub_m, v, false, false, None));
            quotes.insert(
                eid,
                (U256::from(10_000u64), U256::from(10_600u64 - (j as u64) * 100)),
            );
        }
        // Closing edges `v_j -> u_i` with rate 0.96 -> 3-hop cycle `u_i -> M -> v_j -> u_i`
        // has return `~1.06 * 1.06 * 0.96 = 1.0786 > 1.001` (profitable, zero 2-hop pairs!).
        for (j, &v) in out_tokens.iter().enumerate() {
            for (i, &u) in in_tokens.iter().enumerate() {
                let (paddr, pkey) = next_pool(&mut pool_id);
                let eid = format!("e-close-{j}-{i}");
                edges.push(mk_spec(&eid, paddr, &pkey, v, u, false, false, None));
                quotes.insert(eid, (U256::from(10_000u64), U256::from(9_600u64)));
            }
        }

        let table = UnifiedEnumTable::build(UnifiedTableBuildInput {
            static_topology: None,
            edges,
            base_quotes: quotes,
            token_marks: marks,
            base_disabled_edge_ids: BTreeSet::new(),
            standby_edge_ids: BTreeSet::new(),
            public_quote_edge_ids: BTreeSet::new(),
            weth_address: in_tokens[0],
            hop_tokens_per_step: 0,
            allow_protocol_repeats: false,
            initial_hub_tokens: vec![in_tokens[0]],
        })
        .expect("build 9-in x 2-out hub table");

        let funding_id = table.token_id(&in_tokens[0]).expect("u0 funding");
        let funding_slice = [funding_id];
        let (_, closure) = table.ensure_closure_for_query(false, false).expect("closure");
        let guard = table.session().read().expect("read session");

        let mk_query = |limit_bytes: usize| UnifiedEnumQuery {
            mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
            funding_tokens: &funding_slice,
            funding_empty: false,
            min_spread_bps: 10.0,
            max_hops: 3,
            allow_repeated_pools: false,
            allow_repeated_tokens: false,
            allow_protocol_repeats: false,
            prefix_pruning_enabled: false,
            max_prefix_drawdown_bps: 500.0,
            max_results: Some(112),
            threads: 1,
            memory_limit_bytes: limit_bytes as f64,
            deadline_at_ms: f64::INFINITY,
            cancel_flag: None,
            clock: None,
        };

        // Measure exact post-init cursor memory under an ample budget.
        let ample_q = mk_query(1_048_576);
        let init_cursor = match UnifiedSeedPlanner::plan(&guard, &closure, &ample_q, 1_048_576) {
            SeedDecisionOutcome::Ready(UnifiedSeedPlan::BlockScanColdStream(c)) => c,
            _ => panic!("expected cold stream cursor"),
        };
        let init_mem = init_cursor.mem_used_bytes();
        let elem_bytes = std::mem::size_of::<seeds::SpanSignalPairSeed>();
        // Hub heap grows from initial cap 4 to cap 8 -> +4 * 24B = +96B.
        let heap_growth_delta = 4 * 24usize;
        // Budget admits `init_mem + 4 * elem_bytes` alone AND admits `init_mem + heap_growth_delta`
        // alone, but is strictly LESS than `init_mem + 4 * elem_bytes + heap_growth_delta`!
        let double_spend_limit = init_mem + 4 * elem_bytes + (heap_growth_delta / 2);
        let tight_q = mk_query(double_spend_limit);

        let mut tight_cursor =
            match UnifiedSeedPlanner::plan(&guard, &closure, &tight_q, double_spend_limit) {
                SeedDecisionOutcome::Ready(UnifiedSeedPlan::BlockScanColdStream(c)) => c,
                _ => panic!("init must fit within double_spend_limit={double_spend_limit}"),
            };
        assert_eq!(tight_cursor.mem_used_bytes(), init_mem);

        match tight_cursor.next_batch(&closure, 8, 0.0, &tight_q) {
            seeds::ColdCursorBatch::MemoryLimitHit => {}
            seeds::ColdCursorBatch::Batch(b) => panic!(
                "P0-05 FAIL: 9-in x 2-out hub double-spent remaining budget! \
                 returned batch len={} cap={} (out_bytes={}) alongside heap growth (+{heap_growth_delta}B) \
                 under limit={double_spend_limit} (init={init_mem}, peak={})",
                b.len(),
                b.capacity(),
                b.capacity() * elem_bytes,
                tight_cursor.mem_used_bytes()
            ),
            _ => panic!("expected MemoryLimitHit on double-spend budget"),
        }
        assert!(
            tight_cursor.mem_used_bytes() <= double_spend_limit,
            "peak_mem_used ({}) exceeded double_spend_limit ({double_spend_limit})",
            tight_cursor.mem_used_bytes()
        );

        // End-to-end kernel check with the exact same budget MUST report `memory_limit_hit`.
        drop(guard);
        let kernel_res = UnifiedEnumKernel::enumerate(&table, mk_query(double_spend_limit))
            .expect("kernel enumerate on tight 9x2 budget");
        assert!(
            kernel_res.memory_limit_hit && kernel_res.stats.phase == "memory_limit",
            "P0-05 FAIL: UnifiedEnumKernel must propagate MemoryLimitHit on 9-in x 2-out double-spend budget"
        );

        // With exact combined headroom (`init_mem + 8 * elem_bytes + 12 * 24`), batch succeeds
        // and `mem_used_bytes()` strictly includes live `out.capacity() * elem_bytes` + heap growth!
        let enough_limit = init_mem + 8 * elem_bytes + 12 * 24;
        let enough_q = mk_query(enough_limit);
        let guard2 = table.session().read().expect("read session 2");
        let mut ok_cursor =
            match UnifiedSeedPlanner::plan(&guard2, &closure, &enough_q, enough_limit) {
                SeedDecisionOutcome::Ready(UnifiedSeedPlan::BlockScanColdStream(c)) => c,
                _ => panic!("expected cold stream cursor with enough headroom"),
            };
        match ok_cursor.next_batch(&closure, 8, 0.0, &enough_q) {
            seeds::ColdCursorBatch::Batch(b) => {
                assert_eq!(b.len(), 8, "expected full 8-item hub wave burst");
                let min_expected_peak = init_mem + b.capacity() * elem_bytes + heap_growth_delta;
                assert!(
                    ok_cursor.mem_used_bytes() >= min_expected_peak,
                    "expected peak mem ({}) >= init+out+heap ({min_expected_peak})",
                    ok_cursor.mem_used_bytes()
                );
                assert!(ok_cursor.mem_used_bytes() <= enough_limit);
            }
            _ => panic!("expected Batch(8) when combined out+heap budget is sufficient"),
        }
    }

    #[test]
    fn u3_1_compiled_static_graph_two_blocks_and_same_height_reorg_bit_identical() {
        // Build a rich 2..=6 hop graph with >256 distinct cycles, ERC-4626 protocol repeats,
        // standby edges, and extra conflict resources so raw cap = 224, scan cap = 112, and
        // selected seats = 28 are ALL exercised to exact saturation!
        let t6 = addr(0x66);
        let t7 = addr(0x77);
        let t8 = addr(0x88);
        let t9 = addr(0x99);

        let mut static_records: Vec<StaticEdgeRecord> = Vec::new();
        let mut specs: Vec<UnifiedEdgeSpec> = Vec::new();
        let mut push_edge = |edge_id: String,
                             pool_byte: u8,
                             instance_key: String,
                             token_in: Address,
                             token_out: Address,
                             is_protocol: bool,
                             is_standby: bool,
                             extra_conflict: Option<String>| {
            let pool_address = addr(pool_byte);
            let mut conflict_resources = vec![instance_key.clone()];
            if let Some(ex) = extra_conflict {
                conflict_resources.push(ex);
            }
            let mut resources = vec![instance_key.clone()];
            let pool_hex = format!("{pool_address:#x}");
            if !resources.contains(&pool_hex) {
                resources.push(pool_hex);
            }
            static_records.push(StaticEdgeRecord {
                edge_id: edge_id.clone(),
                pool_address,
                instance_key: instance_key.clone(),
                token_in,
                token_out,
                state_resource_key: instance_key.clone(),
                conflict_resources: conflict_resources.clone(),
                is_standby,
                is_protocol,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".into(),
                protocol_action: None,
                edge_kind: "swap".into(),
            });
            specs.push(UnifiedEdgeSpec {
                edge_id,
                pool_address,
                instance_key: instance_key.clone(),
                token_in,
                token_out,
                state_resource_key: instance_key,
                resources,
                conflict_resources,
                is_protocol,
                is_standby,
                conversion: true,
                leaves_standing_position: false,
                depth_score: None,
            });
        };

        // 16 parallel pools WETH -> USDC + 16 parallel pools USDC -> WETH => 256 2-hop pool-sets
        for i in 0..16u8 {
            push_edge(
                format!("wu-{i}"),
                0x10 + i,
                format!("pool-wu-{i}"),
                WETH,
                USDC,
                false,
                false,
                None,
            );
            push_edge(
                format!("uw-{i}"),
                0x20 + i,
                format!("pool-uw-{i}"),
                USDC,
                WETH,
                false,
                false,
                None,
            );
        }
        // 6 parallel 3-hop pools WETH -> USDT -> DAI -> WETH (216 distinct 3-hop cycles)
        for i in 0..6u8 {
            push_edge(
                format!("wt-{i}"),
                0x30 + i,
                format!("pool-wt-{i}"),
                WETH,
                USDT,
                false,
                false,
                None,
            );
            push_edge(
                format!("td-{i}"),
                0x38 + i,
                format!("pool-td-{i}"),
                USDT,
                DAI,
                false,
                false,
                None,
            );
            push_edge(
                format!("dw-{i}"),
                0x40 + i,
                format!("pool-dw-{i}"),
                DAI,
                WETH,
                false,
                false,
                None,
            );
        }
        // 4-hop ERC-4626 protocol repeats: WETH -> USDE -> SUSDE (proto) -> USDE (proto) -> WETH
        for i in 0..4u8 {
            push_edge(
                format!("we-{i}"),
                0x50 + i,
                format!("pool-we-{i}"),
                WETH,
                USDE,
                false,
                false,
                None,
            );
            push_edge(
                format!("es-{i}"),
                0x54 + i,
                format!("pool-es-{i}"),
                USDE,
                SUSDE,
                true,
                false,
                None,
            );
            push_edge(
                format!("se-{i}"),
                0x58 + i,
                format!("pool-se-{i}"),
                SUSDE,
                USDE,
                true,
                false,
                None,
            );
            push_edge(
                format!("ew-{i}"),
                0x5c + i,
                format!("pool-ew-{i}"),
                USDE,
                WETH,
                false,
                false,
                None,
            );
        }
        // 5-hop & 6-hop chains with extra conflict resource on one leg
        for i in 0..3u8 {
            push_edge(
                format!("w6-{i}"),
                0x70 + i,
                format!("pool-w6-{i}"),
                WETH,
                t6,
                false,
                false,
                None,
            );
            push_edge(
                format!("u6-{i}"),
                0x74 + i,
                format!("pool-u6-{i}"),
                USDC,
                t6,
                false,
                false,
                None,
            );
            push_edge(
                format!("67-{i}"),
                0x78 + i,
                format!("pool-67-{i}"),
                t6,
                t7,
                false,
                false,
                Some(format!("shared-vault-{i}")),
            );
            push_edge(
                format!("78-{i}"),
                0x7c + i,
                format!("pool-78-{i}"),
                t7,
                t8,
                false,
                false,
                None,
            );
            push_edge(
                format!("89-{i}"),
                0x80 + i,
                format!("pool-89-{i}"),
                t8,
                t9,
                false,
                false,
                None,
            );
            push_edge(
                format!("9w-{i}"),
                0x84 + i,
                format!("pool-9w-{i}"),
                t9,
                WETH,
                false,
                false,
                None,
            );
        }
        // Dormant standby edge
        push_edge(
            "standby-uw".into(),
            0xee,
            "pool-standby-uw".into(),
            USDC,
            WETH,
            false,
            true,
            None,
        );

        let static_topo = StaticTopology::build(
            1,
            "u3-1-test",
            B256::repeat_byte(0x42),
            static_records,
        );
        // Compile startup-once immutable `Arc<CompiledStaticGraph>` reused across ALL blocks + reorg!
        let compiled_from_specs =
            CompiledStaticGraph::build(None, specs.clone(), WETH).expect("compile static specs");
        let compiled_from_topo =
            CompiledStaticGraph::from_static_topology(Arc::clone(&static_topo), WETH)
                .expect("compile static topo");

        struct BlockCase {
            label: &'static str,
            block_num: u64,
            block_hash: B256,
            seed: u64,
            disabled_id: &'static str,
            overlay_edge: &'static str,
            overlay_out: u64,
        }

        let cases = [
            BlockCase {
                label: "block_100",
                block_num: 100,
                block_hash: B256::repeat_byte(0x10),
                seed: 1,
                disabled_id: "wu-0",
                overlay_edge: "wu-1",
                overlay_out: 1_055_000,
            },
            BlockCase {
                label: "block_101_canonical",
                block_num: 101,
                block_hash: B256::repeat_byte(0x20),
                seed: 7,
                disabled_id: "wu-3",
                overlay_edge: "wu-2",
                overlay_out: 1_072_000,
            },
            BlockCase {
                label: "block_101_same_height_reorg",
                block_num: 101,
                block_hash: B256::repeat_byte(0x2f),
                seed: 19,
                disabled_id: "wu-5",
                overlay_edge: "wu-4",
                overlay_out: 1_088_000,
            },
        ];

        let mut canonical_101_closure = None;
        let mut canonical_101_cycles: Vec<Vec<String>> = Vec::new();
        let mut prev_snapshot_compiled: Option<Arc<CompiledStaticGraph>> = None;

        for case in &cases {
            let mut base_quotes: HashMap<String, (U256, U256)> = HashMap::new();
            let mut qo = QuoteOverlay {
                block_number: case.block_num,
                block_hash: case.block_hash,
                ..QuoteOverlay::default()
            };
            for (idx, sp) in specs.iter().enumerate() {
                // Distinct deterministic per-block profitable rates across all hop buckets
                let bump = 10_000 + (((idx as u64).wrapping_mul(37) + case.seed * 53) % 4_500);
                let amt_in = U256::from(1_000_000u64);
                let amt_out = U256::from(1_000_000u64 + bump);
                base_quotes.insert(sp.edge_id.clone(), (amt_in, amt_out));
                qo.quotes.insert(
                    sp.edge_id.clone(),
                    EdgeQuoteEntry {
                        amount_in_raw: amt_in,
                        amount_out_raw: amt_out,
                    },
                );
            }
            let mut disabled = BTreeSet::new();
            disabled.insert(case.disabled_id.to_string());
            qo.disabled_edge_ids = disabled.clone();

            let mut marks = BTreeMap::new();
            marks.insert(WETH, TokenMarkRate::one());
            for (k, tok) in [USDC, USDT, DAI, USDE, SUSDE, t6, t7, t8, t9]
                .into_iter()
                .enumerate()
            {
                let mark = TokenMarkRate {
                    num: BigUint::from(1_000u64 + case.seed * 3 + k as u64),
                    den: BigUint::from(1_000u64),
                };
                marks.insert(tok, mark.clone());
                qo.token_to_weth_ratios.insert(tok, mark);
            }
            let public_ids: BTreeSet<String> = specs
                .iter()
                .filter(|s| !s.is_standby)
                .map(|s| s.edge_id.clone())
                .collect();

            // 1. Warm table via `build_with_compiled_static` vs Cold `UnifiedEnumTable::build`
            let warm_tbl = UnifiedEnumTable::build_with_compiled_static(
                Arc::clone(&compiled_from_specs),
                UnifiedTableDynamicInput {
                    base_quotes: base_quotes.clone(),
                    token_marks: marks.clone(),
                    base_disabled_edge_ids: disabled.clone(),
                    standby_edge_ids: BTreeSet::new(),
                    public_quote_edge_ids: Some(public_ids.clone()),
                    hop_tokens_per_step: 0,
                    allow_protocol_repeats: true,
                    initial_hub_tokens: vec![WETH],
                },
            )
            .expect("warm build_with_compiled_static");

            let cold_tbl = UnifiedEnumTable::build(UnifiedTableBuildInput {
                static_topology: None,
                edges: specs.clone(),
                base_quotes: base_quotes.clone(),
                token_marks: marks.clone(),
                base_disabled_edge_ids: disabled.clone(),
                standby_edge_ids: BTreeSet::new(),
                public_quote_edge_ids: public_ids.clone(),
                weth_address: WETH,
                hop_tokens_per_step: 0,
                allow_protocol_repeats: true,
                initial_hub_tokens: vec![WETH],
            })
            .expect("cold UnifiedEnumTable::build");

            // 2. Also check `from_block_snapshot_with_compiled_static` and automatic cache in `from_block_snapshot`
            let snap = BlockSnapshot {
                execution_epoch: 1,
                graph_generation: 1,
                block_number: case.block_num,
                block_hash: case.block_hash,
                parent_hash: B256::repeat_byte(0x01),
                timestamp_sec: 1_798_000_000 + case.block_num * 12,
                base_fee_per_gas_wei: 10_000_000_000,
                next_base_fee_wei: 10_500_000_000,
                gas_limit: 36_000_000,
                gas_used: 18_000_000,
                static_topology: Arc::clone(&static_topo),
                quote_overlay: Arc::new(qo),
            };
            let snap_explicit_tbl = UnifiedEnumTable::from_block_snapshot_with_compiled_static(
                Arc::clone(&compiled_from_topo),
                &snap,
                true,
            )
            .expect("from_block_snapshot_with_compiled_static");
            let snap_auto_tbl =
                UnifiedEnumTable::from_block_snapshot(&snap, WETH, true).expect("auto snapshot");
            if let Some(ref prev_c) = prev_snapshot_compiled {
                assert!(
                    Arc::ptr_eq(prev_c, snap_auto_tbl.compiled_static()),
                    "{}: from_block_snapshot must reuse CompiledStaticGraph zero-copy via Arc::ptr_eq",
                    case.label
                );
            }
            prev_snapshot_compiled = Some(Arc::clone(snap_auto_tbl.compiled_static()));

            // 3. Assert 100% bit-identical FrozenClosureTable across warm, cold, and snapshot builds!
            let warm_closure = warm_tbl.load_closure().expect("warm closure");
            let cold_closure = cold_tbl.load_closure().expect("cold closure");
            let snap_closure = snap_explicit_tbl.load_closure().expect("snap closure");
            let auto_closure = snap_auto_tbl.load_closure().expect("auto closure");
            assert!(
                warm_closure.is_bit_identical(&cold_closure),
                "{}: build_with_compiled_static FrozenClosureTable must be 100% bit-identical to cold build",
                case.label
            );
            assert!(
                snap_closure.is_bit_identical(&cold_closure),
                "{}: from_block_snapshot_with_compiled_static FrozenClosureTable must be bit-identical",
                case.label
            );
            assert!(
                auto_closure.is_bit_identical(&cold_closure),
                "{}: from_block_snapshot FrozenClosureTable must be bit-identical",
                case.label
            );

            // 4. OverlayAnchored enumeration (224 raw cycles -> 112 ranked -> 28 seats)
            let ov_input = FrameOverlayInput {
                active_quotes: vec![
                    EdgeQuote::new(
                        case.overlay_edge,
                        U256::from(1_000_000u64),
                        U256::from(case.overlay_out),
                    ),
                    EdgeQuote::new(
                        "wt-0",
                        U256::from(1_000_000u64),
                        U256::from(1_060_000u64 + case.seed * 100),
                    ),
                    EdgeQuote::new(
                        "we-0",
                        U256::from(1_000_000u64),
                        U256::from(1_065_000u64 + case.seed * 100),
                    ),
                    EdgeQuote::new(
                        "w6-0",
                        U256::from(1_000_000u64),
                        U256::from(1_070_000u64 + case.seed * 100),
                    ),
                ],
                passive_quotes: Vec::new(),
                withdrawn_edge_ids: BTreeSet::new(),
                suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
                self_heal_disabled_edge_ids: BTreeSet::new(),
                raw_disabled_edge_ids: BTreeSet::new(),
                include_execution_resources: false,
            };
            let warm_ov = warm_tbl.build_frame_overlay(&ov_input).expect("warm ov");
            let cold_ov = cold_tbl.build_frame_overlay(&ov_input).expect("cold ov");
            let weth_id = warm_tbl.token_id(&WETH).expect("weth id");
            let clock = VirtualClock::new(1_700_000_000_000);

            let run_enum = |tbl: &UnifiedEnumTable, ov: &FrameOverlayLayer| {
                UnifiedEnumKernel::enumerate(
                    tbl,
                    UnifiedEnumQuery {
                        mode: UnifiedEnumMode::OverlayAnchored {
                            overlay: ov,
                            require_overlay_edge: true,
                            required_role_mask: 1,
                        },
                        funding_tokens: &[weth_id],
                        funding_empty: false,
                        min_spread_bps: 1.0,
                        max_hops: DEFAULT_UNIFIED_MAX_HOPS,
                        allow_repeated_pools: false,
                        allow_repeated_tokens: false,
                        allow_protocol_repeats: true,
                        prefix_pruning_enabled: true,
                        max_prefix_drawdown_bps: 500.0,
                        max_results: Some(DEFAULT_UNIFIED_RAW_SEARCH_CAP),
                        threads: 2,
                        memory_limit_bytes: 128.0 * 1024.0 * 1024.0,
                        deadline_at_ms: 1_700_000_060_000.0,
                        cancel_flag: None,
                        clock: Some(&clock),
                    },
                )
                .expect("overlay enum")
            };

            let warm_res = run_enum(&warm_tbl, &warm_ov);
            let cold_res = run_enum(&cold_tbl, &cold_ov);
            assert_eq!(
                warm_res.cycles.len(),
                DEFAULT_UNIFIED_RAW_SEARCH_CAP,
                "{}: test fixture must saturate full 224 raw cycles",
                case.label
            );
            assert_eq!(warm_res.cycles.len(), cold_res.cycles.len());
            for (wc, cc) in warm_res.cycles.iter().zip(&cold_res.cycles) {
                assert_eq!(wc.edge_slots, cc.edge_slots);
                assert_eq!(wc.edge_ids, cc.edge_ids);
                assert_eq!(wc.hops, cc.hops);
                assert_eq!(wc.spread_num, cc.spread_num);
                assert_eq!(wc.spread_den, cc.spread_den);
                assert_eq!(wc.spread_bps.to_bits(), cc.spread_bps.to_bits());
            }

            // 5. Seat selection parity: exact 112 ranked candidates & exact 28 selected seats!
            let empty_rej: HashSet<String> = HashSet::new();
            let select_for = |tbl: &UnifiedEnumTable,
                              ov: &FrameOverlayLayer,
                              cycles: &[UnifiedEnumCycle]| {
                UnifiedSeatSelector::select(&UnifiedSeatSelectionRequest {
                    cycles,
                    index: tbl.topology_index(),
                    active_quotes: &ov.active_quote_map,
                    base_quotes: tbl.base_quotes(),
                    token_marks: tbl.base_marks(),
                    extra_marks: &ov.extra_marks,
                    weth_address: WETH,
                    disabled_edge_ids: &ov.effective_disabled,
                    rejected_pool_instance_keys: &empty_rej,
                    touched_instance_keys: &ov.touched_instance_keys,
                    incumbent_route_edge_ids: None,
                    max_cycles: DEFAULT_UNIFIED_MAX_SEATS,
                    distinct_scan_cap: DEFAULT_UNIFIED_SCAN_CAP,
                    multi_cycle_packing_enabled: true,
                    requested_fine_top_k: None,
                    use_two_sided_capacity: false,
                })
            };
            let warm_sel = select_for(&warm_tbl, &warm_ov, &warm_res.cycles);
            let cold_sel = select_for(&cold_tbl, &cold_ov, &cold_res.cycles);
            assert_eq!(
                warm_sel.ranked_candidates.len(),
                DEFAULT_UNIFIED_SCAN_CAP,
                "{}: test fixture must saturate 112 ranked candidates",
                case.label
            );
            assert_eq!(
                warm_sel.finalized.selected_seats.len(),
                DEFAULT_UNIFIED_MAX_SEATS,
                "{}: test fixture must saturate 28 selected seats",
                case.label
            );
            assert_eq!(
                warm_sel.ranked_candidates.len(),
                cold_sel.ranked_candidates.len()
            );
            for (wr, cr) in warm_sel
                .ranked_candidates
                .iter()
                .zip(&cold_sel.ranked_candidates)
            {
                assert_eq!(wr.edge_ids, cr.edge_ids);
                assert_eq!(wr.spread_num, cr.spread_num);
                assert_eq!(wr.spread_den, cr.spread_den);
                assert_eq!(wr.spread_bps.to_bits(), cr.spread_bps.to_bits());
                assert_eq!(wr.hops, cr.hops);
                assert_eq!(wr.hop_bucket, cr.hop_bucket);
                assert_eq!(wr.in_bucket_rank, cr.in_bucket_rank);
                assert_eq!(wr.merged_rank, cr.merged_rank);
            }
            assert_eq!(
                warm_sel.finalized.selected_seats.len(),
                cold_sel.finalized.selected_seats.len()
            );
            for (ws, cs) in warm_sel
                .finalized
                .selected_seats
                .iter()
                .zip(&cold_sel.finalized.selected_seats)
            {
                assert_eq!(ws.edge_ids, cs.edge_ids);
                assert_eq!(ws.pool_set_key, cs.pool_set_key);
                assert_eq!(ws.spread_bps.to_bits(), cs.spread_bps.to_bits());
                assert_eq!(ws.hops, cs.hops);
                assert_eq!(ws.in_bucket_rank, cs.in_bucket_rank);
                assert_eq!(ws.merged_rank, cs.merged_rank);
            }

            // 6. Verify BlockScan parity too (cold stream)!
            let run_blockscan = |tbl: &UnifiedEnumTable| {
                UnifiedEnumKernel::enumerate(
                    tbl,
                    UnifiedEnumQuery {
                        mode: UnifiedEnumMode::BlockScan { signal_pairs: None },
                        funding_tokens: &[weth_id],
                        funding_empty: false,
                        min_spread_bps: 1.0,
                        max_hops: DEFAULT_UNIFIED_MAX_HOPS,
                        allow_repeated_pools: false,
                        allow_repeated_tokens: false,
                        allow_protocol_repeats: true,
                        prefix_pruning_enabled: true,
                        max_prefix_drawdown_bps: 500.0,
                        max_results: Some(DEFAULT_UNIFIED_RAW_SEARCH_CAP),
                        threads: 2,
                        memory_limit_bytes: 128.0 * 1024.0 * 1024.0,
                        deadline_at_ms: 1_700_000_060_000.0,
                        cancel_flag: None,
                        clock: Some(&clock),
                    },
                )
                .expect("blockscan enum")
            };
            let warm_bs = run_blockscan(&warm_tbl);
            let cold_bs = run_blockscan(&cold_tbl);
            assert_eq!(warm_bs.cycles.len(), DEFAULT_UNIFIED_RAW_SEARCH_CAP);
            assert_eq!(warm_bs.cycles.len(), cold_bs.cycles.len());
            for (wc, cc) in warm_bs.cycles.iter().zip(&cold_bs.cycles) {
                assert_eq!(wc.edge_slots, cc.edge_slots);
                assert_eq!(wc.spread_num, cc.spread_num);
                assert_eq!(wc.spread_den, cc.spread_den);
                assert_eq!(wc.spread_bps.to_bits(), cc.spread_bps.to_bits());
            }

            if case.label == "block_101_canonical" {
                canonical_101_closure = Some(warm_closure);
                canonical_101_cycles = warm_res
                    .cycles
                    .iter()
                    .map(|c| c.edge_ids.clone())
                    .collect();
            } else if case.label == "block_101_same_height_reorg" {
                let prev_c = canonical_101_closure
                    .as_ref()
                    .expect("canonical 101 closure recorded");
                assert!(
                    !warm_closure.is_bit_identical(prev_c),
                    "same-height reorg MUST rebuild a distinct FrozenClosureTable (zero stale patching)"
                );
                let reorg_cycles: Vec<Vec<String>> = warm_res
                    .cycles
                    .iter()
                    .map(|c| c.edge_ids.clone())
                    .collect();
                assert_ne!(
                    reorg_cycles, canonical_101_cycles,
                    "same-height reorg MUST reflect reorged quotes & disabled edges"
                );
            }
        }
    }
}
