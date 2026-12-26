//! Unified Lossless 2–6 Hop Enumeration Table, Kernel & 28-Seat Selector (`mev-graph-enum::unified`).
//!
//! Unifies `closure.rs` and `joint_dfs.rs` into ONE high-speed lossless engine shared by
//! BlockScan, State-Stream, and Backrun:
//! - [`UnifiedEnumTable`]: zero-copy `Arc<StaticTopology>` + flat pre-sorted `CsrAdj` + lock-free
//!   `ArcSwap<FrozenClosureTable>` + `out_bloom / in_bloom + TokenAdjOverride` incremental overlay
//!   layering + R-13 clean `effective_disabled` + R-22 `BULK_POOL` read-lock atomic bound refresh;
//! - [`UnifiedEnumKernel`]: unified 2–6 hop lossless B&B for BOTH `OverlayAnchored` (State-Stream /
//!   Backrun) and `BlockScan` modes, absorbing `PrefixBounds` dual-bound prefix pruning, direct
//!   final-hop closure pruning (`final_hop_unclosed_pruned`), per-thread reusable
//!   [`UnifiedWorkerState`], R-21 `< 1 ms` `cancel_flag` abort, R-02 `OwnedSparse` long-tail
//!   coverage, R-04 4-hop ERC-4626 `allow_protocol_repeats`, and ADR-008 injected `RuntimeClock`;
//! - [`UnifiedSeatSelector`]: 28-seat R3a selection with R-24 two-sided min-depth capacity
//!   ranking and post-dedup Seat #1 incumbent preservation.

#![forbid(unsafe_code)]

pub mod kernel;
pub mod selector;
pub mod table;
pub mod workspace;

pub use kernel::{
    UnifiedEnumCycle, UnifiedEnumKernel, UnifiedEnumMode, UnifiedEnumQuery, UnifiedEnumResult,
};
pub use selector::{
    estimate_cycle_two_sided_capacity_weth, UnifiedSeatSelectionRequest,
    UnifiedSeatSelectionResult, UnifiedSeatSelector, DEFAULT_UNIFIED_MAX_SEATS,
    DEFAULT_UNIFIED_SCAN_CAP,
};
pub use table::{
    AdmittedOverlayEdge, FrameOverlayInput, FrameOverlayLayer, UnifiedEdgeSpec, UnifiedEnumTable,
    UnifiedTableBuildInput,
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

        // 4. Zero-copy bloom + TokenAdjOverride verified: USDC outgoing overridden, DAI untouched!
        let usdc_id = table.token_id(&USDC).expect("usdc id");
        assert!(ov.has_outgoing_override(usdc_id));
        let eff_usdc_out = table.effective_adj_edge_ids(false, usdc_id, Some(&ov));
        let prop_slot = table.edge_slot("prop-active").expect("prop slot");
        let withdrawn_slot = table.edge_slot("edge-withdrawn").expect("w slot");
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
    fn r24_two_sided_capacity_penalizes_dust_zombie_pools_and_pins_incumbent() {
        let mut base_quotes = HashMap::new();
        // Real deep pool cycle: 1 WETH <-> 1.01 WETH-equiv, depth 5000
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
        // Dust zombie output pool: probed with 1 WETH in, returns only 100 wei out!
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

        let cap_deep = estimate_cycle_two_sided_capacity_weth(
            &["deep-1".into(), "deep-2".into()],
            table.topology_index(),
            &HashMap::new(),
            table.base_quotes(),
            table.base_marks(),
            WETH,
        );
        let cap_zombie = estimate_cycle_two_sided_capacity_weth(
            &["zombie-out-1".into(), "zombie-out-2".into()],
            table.topology_index(),
            &HashMap::new(),
            table.base_quotes(),
            table.base_marks(),
            WETH,
        );
        assert!(
            cap_deep > &cap_zombie * BigUint::from(1_000_000_000u64),
            "R-24: deep pool capacity ({cap_deep}) must strictly crush dust-output zombie ({cap_zombie})"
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
            use_two_sided_capacity: true,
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
}
