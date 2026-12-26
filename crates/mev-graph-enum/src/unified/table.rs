//! Stage 3 Unified Enumeration Table (`UnifiedEnumTable`):
//! - Immutable base graph backed zero-copy by `Arc<StaticTopology>` + flat pre-sorted `CsrAdj`
//!   outgoing/incoming adjacency arrays + lossless `FrozenClosureTable` behind lock-free `ArcSwap`;
//! - Zero-copy per-frame overlay layering (`FrameOverlayLayer`) with `out_bloom / in_bloom / edge_bloom`
//!   (`OverlayBloom256`) + `TokenAdjOverride` (with incremental per-token projection cache) layering
//!   Active R2 quotes + Passive Self-Heal quotes over the immutable base CSR;
//! - Strict R-13 `effective_disabled` blocking (`withdrawn`, `suppressed_ever_priced_diff`,
//!   `standby_only`, `self_heal_disabled`) without poisoning healthy base public pools (`POOL_U1`);
//! - Exact `0 wei` `(amount_in, amount_out)` preservation on every admitted edge;
//! - R-22 concurrent read-lock `BULK_POOL` `FrozenClosureTable` upper-bound atomic refresh!

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::hash::Hasher;
use std::sync::{Arc, RwLock};

use alloy_primitives::{Address, U256};
use arc_swap::ArcSwap;
use mev_contracts::recording_facts::{
    RecordedEnumTableEdgeFact, RecordedEnumTableRole, RecordedEnumTableStatus,
};
use mev_contracts::snapshot::{BlockSnapshot, StaticTopology};
use num_bigint::BigUint;

use crate::closure::{EffectiveClosureState, FrozenClosureTable};
use crate::econ_rules::{
    biguint_ratio_f64, derive_bidirectional_extra_marks, evaluate_overlay_edge_valuation,
    expand_disabled_edges_preserving_fresh_quotes, filter_passive_edges_against_active, EdgeQuote,
    EdgeTopologyIndex, EdgeTopologyRecord, EdgeValuationStatus, TokenMarkRate,
};
use crate::joint_dfs::{
    fast_positive_ratio_float, CompactJointSlices, CsrStep, FxHashMap, FxHashSet, FxHasher,
    JointDfsSessionHandle, JointSessionState, OverlayBloom256, TokenAdjOverride,
};

const MAX_UNIFIED_OVERLAY_CACHE_ENTRIES: usize = 1024;

#[inline]
pub(crate) fn u256_to_biguint(v: U256) -> BigUint {
    BigUint::from_bytes_be(&v.to_be_bytes::<32>())
}

/// Specification of a single edge loaded into [`UnifiedEnumTable`].
#[derive(Debug, Clone, PartialEq)]
pub struct UnifiedEdgeSpec {
    pub edge_id: String,
    pub pool_address: Address,
    pub instance_key: String,
    pub token_in: Address,
    pub token_out: Address,
    pub state_resource_key: String,
    pub resources: Vec<String>,
    pub conflict_resources: Vec<String>,
    pub is_protocol: bool,
    pub is_standby: bool,
    pub conversion: bool,
    pub leaves_standing_position: bool,
    pub depth_score: Option<f64>,
}

/// Input bundle used to construct a [`UnifiedEnumTable`].
#[derive(Debug, Clone)]
pub struct UnifiedTableBuildInput {
    pub static_topology: Option<Arc<StaticTopology>>,
    pub edges: Vec<UnifiedEdgeSpec>,
    pub base_quotes: HashMap<String, (U256, U256)>,
    pub token_marks: BTreeMap<Address, TokenMarkRate>,
    pub base_disabled_edge_ids: BTreeSet<String>,
    /// ONLY genuinely dormant PropAMM edges (R-13). Healthy base public pools MUST NEVER be placed here.
    pub standby_edge_ids: BTreeSet<String>,
    /// Public quote edge IDs eligible for transient bidirectional `extraMarks` derivation.
    pub public_quote_edge_ids: BTreeSet<String>,
    pub weth_address: Address,
    /// `0` = lossless all-edges (default for unified engine).
    pub hop_tokens_per_step: usize,
    pub allow_protocol_repeats: bool,
    pub initial_hub_tokens: Vec<Address>,
}

/// Active/passive overlay inputs for a single State-Stream / Backrun frame.
#[derive(Debug, Clone, Default)]
pub struct FrameOverlayInput {
    pub active_quotes: Vec<EdgeQuote>,
    pub passive_quotes: Vec<EdgeQuote>,
    pub withdrawn_edge_ids: BTreeSet<String>,
    pub suppressed_ever_priced_diff_edge_ids: BTreeSet<String>,
    pub self_heal_disabled_edge_ids: BTreeSet<String>,
    pub raw_disabled_edge_ids: BTreeSet<String>,
    pub include_execution_resources: bool,
}

/// An overlay edge admitted into [`FrameOverlayLayer`] carrying exact `0 wei` quote amounts.
#[derive(Debug, Clone, PartialEq)]
pub struct AdmittedOverlayEdge {
    pub slot: u32,
    pub edge_id: String,
    pub role_mask: u8,
    pub amount_in: U256,
    pub amount_out: U256,
    pub rate_num: BigUint,
    pub rate_den: BigUint,
    pub val_num: BigUint,
    pub val_den: BigUint,
    pub val_float: f64,
    pub quote_float: f64,
    pub improved: bool,
}

type BloomAndAdjOverrides = (
    OverlayBloom256,
    OverlayBloom256,
    OverlayBloom256,
    FxHashMap<u32, Arc<TokenAdjOverride>>,
    FxHashMap<u32, Arc<TokenAdjOverride>>,
);

#[derive(Clone, PartialEq, Eq)]
struct OverlayTokSigEntry {
    slot: u32,
    active: bool,
    val_bits: u64,
    quote_bits: u64,
}

struct CachedUnifiedTokOverride {
    sig_hash: u64,
    entries: Vec<OverlayTokSigEntry>,
    adj: Arc<TokenAdjOverride>,
}

#[derive(Default)]
struct UnifiedOverlayCache {
    base_revision: u64,
    entries: FxHashMap<(bool, u32), CachedUnifiedTokOverride>,
}

/// Zero-copy incremental overlay layer for a single frame (Active R2 + Passive Self-Heal)
/// over an immutable base CSR in [`UnifiedEnumTable`].
pub struct FrameOverlayLayer {
    pub base_revision: u64,
    pub effective_disabled: BTreeSet<String>,
    pub(crate) base_disabled_and_standby: Arc<BTreeSet<String>>,
    pub disabled_slots: Vec<u32>,
    pub extra_marks: BTreeMap<Address, TokenMarkRate>,
    pub admitted_edges: Vec<AdmittedOverlayEdge>,
    pub admitted_by_edge_id: HashMap<String, usize>,
    pub active_quote_map: HashMap<String, (U256, U256)>,
    pub touched_instance_keys: HashSet<String>,
    pub enum_table_facts: Vec<RecordedEnumTableEdgeFact>,
    pub has_passive: bool,
    pub(crate) edge_bloom: OverlayBloom256,
    pub(crate) out_bloom: OverlayBloom256,
    pub(crate) in_bloom: OverlayBloom256,
    pub(crate) outgoing_overrides: FxHashMap<u32, Arc<TokenAdjOverride>>,
    pub(crate) incoming_overrides: FxHashMap<u32, Arc<TokenAdjOverride>>,
}

impl FrameOverlayLayer {
    /// Returns the admitted overlay edge record for `edge_id`, if admitted.
    #[inline]
    pub fn admitted_edge(&self, edge_id: &str) -> Option<&AdmittedOverlayEdge> {
        let &idx = self.admitted_by_edge_id.get(edge_id)?;
        self.admitted_edges.get(idx)
    }

    /// Returns true if `edge_id` is blocked by `effective_disabled` or immutable
    /// `base_disabled_and_standby` and NOT positively admitted.
    #[inline]
    pub fn is_blocked(&self, edge_id: &str) -> bool {
        if self.admitted_by_edge_id.contains_key(edge_id) {
            return false;
        }
        self.effective_disabled.contains(edge_id)
            || self.base_disabled_and_standby.contains(edge_id)
    }

    /// Returns true if token `tok_id` has a zero-copy outgoing `TokenAdjOverride` (bloom-gated).
    #[inline]
    pub fn has_outgoing_override(&self, tok_id: u32) -> bool {
        self.out_bloom.may_contain(tok_id as usize)
            && self.outgoing_overrides.contains_key(&tok_id)
    }

    /// Returns true if token `tok_id` has a zero-copy incoming `TokenAdjOverride` (bloom-gated).
    #[inline]
    pub fn has_incoming_override(&self, tok_id: u32) -> bool {
        self.in_bloom.may_contain(tok_id as usize) && self.incoming_overrides.contains_key(&tok_id)
    }

    /// Returns number of dirty tokens with outgoing `TokenAdjOverride` layers.
    #[inline]
    pub fn outgoing_override_count(&self) -> usize {
        self.outgoing_overrides.len()
    }

    /// Returns number of dirty tokens with incoming `TokenAdjOverride` layers.
    #[inline]
    pub fn incoming_override_count(&self) -> usize {
        self.incoming_overrides.len()
    }

    /// Bloom probe for touched slot IDs (1 CPU cycle).
    #[inline]
    pub fn edge_bloom_may_contain(&self, slot: u32) -> bool {
        self.edge_bloom.may_contain(slot as usize)
    }
}

/// Unified lossless enumeration table shared by BlockScan, State-Stream, and Backrun.
///
/// Holds:
/// - Zero-copy `Option<Arc<StaticTopology>>` (R-28);
/// - Immutable flat pre-sorted `CsrAdj` outgoing/incoming arrays inside `JointDfsSessionHandle`;
/// - SINGLE authoritative lock-free `Arc<ArcSwap<Option<Arc<EffectiveClosureState>>>>` shared
///   directly with `JointSessionState` (`P0-06`) — zero dual-cache split, updated atomically in
///   ~100 ns on `BULK_POOL` under `session.read()` (R-22);
/// - Optional 2-Pool-Core mask applied ONLY when `!query.allow_repeated_pools` (`P0-04`);
/// - Incremental `TokenAdjOverride` projection cache for zero-copy per-frame overlay layering.
pub struct UnifiedEnumTable {
    base_revision: u64,
    static_topology: Option<Arc<StaticTopology>>,
    topology_index: EdgeTopologyIndex,
    edge_id_to_slot: HashMap<String, u32>,
    slot_to_edge_id: Vec<String>,
    edge_specs: Vec<UnifiedEdgeSpec>,
    token_addrs: Vec<Address>,
    token_addr_to_id: HashMap<Address, u32>,
    pools_len: usize,
    base_quotes: HashMap<String, (U256, U256)>,
    base_marks: BTreeMap<Address, TokenMarkRate>,
    base_disabled_edge_ids: BTreeSet<String>,
    standby_edge_ids: BTreeSet<String>,
    /// Precomputed immutable union `base_disabled_edge_ids ∪ standby_edge_ids` (all already have
    /// `has_value == false` in `JointSessionState::edges()`) so hot `build_frame_overlay()` NEVER
    /// clones tens of thousands of `String`s per State-Stream frame!
    base_disabled_and_standby: Arc<BTreeSet<String>>,
    public_quote_edge_ids: BTreeSet<String>,
    weth_address: Address,
    session: Arc<JointDfsSessionHandle>,
    /// Exact same `Arc<ArcSwap<...>>` owned by `JointSessionState` (`P0-06` — ONE authority!).
    effective_state: Arc<ArcSwap<Option<Arc<EffectiveClosureState>>>>,
    overlay_cache: RwLock<UnifiedOverlayCache>,
}

impl UnifiedEnumTable {
    /// Builds a [`UnifiedEnumTable`] directly from an immutable [`BlockSnapshot`], reusing
    /// `Arc<StaticTopology>` zero-copy (`Arc::ptr_eq` preserved per R-28!).
    pub fn from_block_snapshot(
        snapshot: &BlockSnapshot,
        weth_address: Address,
        allow_protocol_repeats: bool,
    ) -> Result<Self, String> {
        let topo = Arc::clone(&snapshot.static_topology);
        let overlay = &snapshot.quote_overlay;

        let mut edges = Vec::with_capacity(topo.edges.len());
        let mut standby_edge_ids = topo.standby_edge_ids.clone();
        let mut public_quote_edge_ids = BTreeSet::new();

        for rec in &topo.edges {
            let mut resources = vec![rec.state_resource_key.clone()];
            if !resources.contains(&rec.instance_key) {
                resources.push(rec.instance_key.clone());
            }
            // Only add raw pool_address for standalone pools (never singleton managers like
            // UniV4 PoolManager or Balancer Vault where instance_key carries `:poolId`).
            if !rec.instance_key.contains(':') {
                let pool_hex = format!("{:#x}", rec.pool_address);
                if !resources.contains(&pool_hex) {
                    resources.push(pool_hex);
                }
            }
            let mut conflict_resources = rec.conflict_resources.clone();
            if !conflict_resources.contains(&rec.instance_key) {
                conflict_resources.push(rec.instance_key.clone());
            }
            if rec.is_standby {
                standby_edge_ids.insert(rec.edge_id.clone());
            } else {
                public_quote_edge_ids.insert(rec.edge_id.clone());
            }
            edges.push(UnifiedEdgeSpec {
                edge_id: rec.edge_id.clone(),
                pool_address: rec.pool_address,
                instance_key: rec.instance_key.clone(),
                token_in: rec.token_in,
                token_out: rec.token_out,
                state_resource_key: rec.state_resource_key.clone(),
                resources,
                conflict_resources,
                is_protocol: rec.is_protocol,
                is_standby: rec.is_standby,
                conversion: rec.conversion,
                leaves_standing_position: rec.leaves_standing_position,
                depth_score: None,
            });
        }

        let mut base_quotes = HashMap::with_capacity(overlay.quotes.len());
        for (eid, entry) in &overlay.quotes {
            base_quotes.insert(eid.clone(), (entry.amount_in_raw, entry.amount_out_raw));
        }

        let mut token_marks = BTreeMap::new();
        token_marks.insert(weth_address, TokenMarkRate::one());
        for (&tok, mark) in &overlay.token_to_weth_ratios {
            if mark.is_valid() {
                token_marks.insert(tok, mark.clone());
            }
        }

        Self::build(UnifiedTableBuildInput {
            static_topology: Some(topo),
            edges,
            base_quotes,
            token_marks,
            base_disabled_edge_ids: overlay.disabled_edge_ids.clone(),
            standby_edge_ids,
            public_quote_edge_ids,
            weth_address,
            hop_tokens_per_step: 0,
            allow_protocol_repeats,
            initial_hub_tokens: vec![weth_address],
        })
    }

    /// Builds a [`UnifiedEnumTable`] from explicit edge specs, exact `0 wei` base quotes,
    /// token marks, and disabled/standby sets.
    pub fn build(input: UnifiedTableBuildInput) -> Result<Self, String> {
        let edge_count = input.edges.len();
        let mut topology_index = EdgeTopologyIndex::new();
        let mut edge_id_to_slot: HashMap<String, u32> = HashMap::with_capacity(edge_count);
        let mut slot_to_edge_id: Vec<String> = Vec::with_capacity(edge_count);
        let mut token_addrs: Vec<Address> = Vec::new();
        let mut token_names: Vec<String> = Vec::new();
        let mut token_addr_to_id: HashMap<Address, u32> = HashMap::new();
        let mut pool_key_to_id: HashMap<String, u32> = HashMap::new();

        let intern_token = |addr: Address,
                            addrs: &mut Vec<Address>,
                            names: &mut Vec<String>,
                            map: &mut HashMap<Address, u32>|
         -> u32 {
            if let Some(&id) = map.get(&addr) {
                return id;
            }
            let id = addrs.len() as u32;
            addrs.push(addr);
            names.push(format!("{addr:#x}"));
            map.insert(addr, id);
            id
        };

        let intern_pool = |key: &str, map: &mut HashMap<String, u32>| -> u32 {
            if let Some(&id) = map.get(key) {
                return id;
            }
            let id = map.len() as u32;
            map.insert(key.to_string(), id);
            id
        };

        // Ensure WETH is always interned.
        let _ = intern_token(
            input.weth_address,
            &mut token_addrs,
            &mut token_names,
            &mut token_addr_to_id,
        );

        let mut from_vec: Vec<u32> = Vec::with_capacity(edge_count);
        let mut to_vec: Vec<u32> = Vec::with_capacity(edge_count);
        let mut pool_vec: Vec<u32> = Vec::with_capacity(edge_count);
        let mut is_protocol_vec: Vec<u8> = Vec::with_capacity(edge_count);
        let mut extra_offsets: Vec<u32> = Vec::with_capacity(edge_count + 1);
        let mut extra_pools: Vec<u32> = Vec::new();
        let mut any_extra = false;

        let mut standby_edge_ids = input.standby_edge_ids;
        let mut base_marks = input.token_marks;
        base_marks
            .entry(input.weth_address)
            .or_insert_with(TokenMarkRate::one);
        // Native ETH (`Address::ZERO`, e.g. Uniswap V4 native ETH legs) is 1:1 with WETH,
        // matching `econ_rules::convert_token_amount_to_weth_wei`.
        base_marks
            .entry(Address::ZERO)
            .or_insert_with(TokenMarkRate::one);

        // Pass 1: Intern topology, slots, tokens, and physical/conflict pool IDs.
        for (slot_usize, spec) in input.edges.iter().enumerate() {
            let slot = slot_usize as u32;
            edge_id_to_slot.insert(spec.edge_id.clone(), slot);
            slot_to_edge_id.push(spec.edge_id.clone());
            if spec.is_standby {
                standby_edge_ids.insert(spec.edge_id.clone());
            }

            topology_index.insert(EdgeTopologyRecord {
                edge_id: spec.edge_id.clone(),
                instance_key: spec.instance_key.clone(),
                token_in: spec.token_in,
                token_out: spec.token_out,
                resources: spec.resources.clone(),
                conflict_resources: spec.conflict_resources.clone(),
                depth_score: spec.depth_score,
                leaves_standing_position: spec.leaves_standing_position,
                conversion: spec.conversion,
            });

            let f_id = intern_token(
                spec.token_in,
                &mut token_addrs,
                &mut token_names,
                &mut token_addr_to_id,
            );
            let t_id = intern_token(
                spec.token_out,
                &mut token_addrs,
                &mut token_names,
                &mut token_addr_to_id,
            );
            let p_id = intern_pool(&spec.instance_key, &mut pool_key_to_id);

            extra_offsets.push(extra_pools.len() as u32);
            for cr in &spec.conflict_resources {
                if cr != &spec.instance_key {
                    let cr_id = intern_pool(cr, &mut pool_key_to_id);
                    if cr_id != p_id {
                        extra_pools.push(cr_id);
                        any_extra = true;
                    }
                }
            }

            from_vec.push(f_id);
            to_vec.push(t_id);
            pool_vec.push(p_id);
            is_protocol_vec.push(u8::from(spec.is_protocol));
        }
        extra_offsets.push(extra_pools.len() as u32);

        // Pass 1.5 (`P0-04`): Compute lossless fixed-point 2-Pool-Core mask separately WITHOUT
        // dropping edges from `JointSessionState`! The full topology stays live for queries with
        // `allow_repeated_pools == true`, while `!allow_repeated_pools` applies `core_alive` inside
        // `FrozenClosureTable` so 1-pool dead-end leaves never pollute hub upper bounds.
        let core_alive = compute_lossless_two_pool_core(
            &from_vec,
            &to_vec,
            &pool_vec,
            &extra_offsets,
            &extra_pools,
            &input.edges,
            token_addrs.len(),
        );

        // Pass 2 (`P0-03`): Decouple executable raw quotes (`amt_in > 0 && amt_out > 0` => `has_value = 1`)
        // from WETH `token_marks`! NEVER drop a valid executable edge because a token lacks a WETH mark!
        let mut has_value_vec: Vec<u8> = Vec::with_capacity(edge_count);
        let mut val_float_vec: Vec<f64> = Vec::with_capacity(edge_count);
        let mut quote_float_vec: Vec<f64> = Vec::with_capacity(edge_count);
        let mut bigint_words: Vec<u32> = Vec::with_capacity(edge_count * 4);
        let mut bigint_offsets: Vec<u32> = Vec::with_capacity(edge_count * 4 + 1);
        let mut token_live_pools: Vec<FxHashSet<u32>> =
            vec![FxHashSet::default(); token_addrs.len()];

        for (slot_usize, spec) in input.edges.iter().enumerate() {
            let is_disabled = input.base_disabled_edge_ids.contains(&spec.edge_id)
                || standby_edge_ids.contains(&spec.edge_id)
                || !spec.conversion;

            let mut admitted_base = false;
            if !is_disabled {
                if let Some(&(amt_in, amt_out)) = input.base_quotes.get(&spec.edge_id) {
                    if !amt_in.is_zero() && !amt_out.is_zero() {
                        let rn = u256_to_biguint(amt_out);
                        let rd = u256_to_biguint(amt_in);
                        let qf = fast_positive_ratio_float(&rn, &rd);

                        bigint_offsets.push(bigint_words.len() as u32);
                        bigint_words.extend_from_slice(&rn.to_u32_digits());
                        bigint_offsets.push(bigint_words.len() as u32);
                        bigint_words.extend_from_slice(&rd.to_u32_digits());

                        let val_opt = match (
                            base_marks.get(&spec.token_in),
                            base_marks.get(&spec.token_out),
                        ) {
                            (Some(m_in), Some(m_out)) if m_in.is_valid() && m_out.is_valid() => {
                                let vn = &rn * &m_out.num * &m_in.den;
                                let vd = &rd * &m_out.den * &m_in.num;
                                let vf = fast_positive_ratio_float(&vn, &vd);
                                Some((vn, vd, vf))
                            }
                            _ => None,
                        };

                        if let Some((vn, vd, vf)) = val_opt {
                            bigint_offsets.push(bigint_words.len() as u32);
                            bigint_words.extend_from_slice(&vn.to_u32_digits());
                            bigint_offsets.push(bigint_words.len() as u32);
                            bigint_words.extend_from_slice(&vd.to_u32_digits());
                            val_float_vec.push(if vf.is_finite() && vf > 0.0 {
                                vf
                            } else {
                                f64::NAN
                            });
                        } else {
                            // Executable quote without WETH mark: keep empty `val_n/val_d` (`has_val = false`)!
                            let pos = bigint_words.len() as u32;
                            bigint_offsets.push(pos);
                            bigint_offsets.push(pos);
                            val_float_vec.push(f64::NAN);
                        }

                        has_value_vec.push(1);
                        quote_float_vec.push(if qf.is_finite() && qf > 0.0 {
                            qf
                        } else {
                            f64::NAN
                        });
                        if core_alive[slot_usize] {
                            let f_id = from_vec[slot_usize] as usize;
                            let t_id = to_vec[slot_usize] as usize;
                            let p_id = pool_vec[slot_usize];
                            token_live_pools[f_id].insert(p_id);
                            token_live_pools[t_id].insert(p_id);
                        }
                        admitted_base = true;
                    }
                }
            }

            if !admitted_base {
                let pos = bigint_words.len() as u32;
                bigint_offsets.push(pos);
                bigint_offsets.push(pos);
                bigint_offsets.push(pos);
                bigint_offsets.push(pos);
                has_value_vec.push(0);
                val_float_vec.push(1.0);
                quote_float_vec.push(0.0);
            }
        }
        bigint_offsets.push(bigint_words.len() as u32);

        let pools_len = pool_key_to_id.len().max(1);
        let mut session = JointSessionState::new();
        session.reset_slots_slices(CompactJointSlices {
            from: &from_vec,
            to: &to_vec,
            pool: &pool_vec,
            has_value: &has_value_vec,
            val_float: &val_float_vec,
            quote_float: &quote_float_vec,
            bigint_words: &bigint_words,
            bigint_offsets: &bigint_offsets,
            token_names,
            pools_len: pools_len as u32,
            signal_buys: &[],
            signal_sells: &[],
            funding_tokens: &[],
            funding_empty: true,
            min_spread_bps: 0.0,
            max_hops: 6.0,
            allow_repeated_pools: false,
            allow_repeated_tokens: false,
            prefix_pruning_enabled: true,
            max_prefix_drawdown_bps: 500.0,
            hop_tokens_per_step: input.hop_tokens_per_step as f64,
            deadline_at_ms: f64::INFINITY,
            threads: 1,
            memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
            extra_resource_offsets: any_extra.then_some(&extra_offsets),
            extra_resource_pools: any_extra.then_some(&extra_pools),
            is_protocol: Some(&is_protocol_vec),
        })?;

        // Seed WETH = 1.0 and all known finite positive `token_marks` for telescoping BFS scales (`P0-03`).
        let mut token_seed_scales = vec![0.0_f64; token_addrs.len()];
        for (tid, addr) in token_addrs.iter().enumerate() {
            if *addr == input.weth_address || *addr == Address::ZERO {
                token_seed_scales[tid] = 1.0;
            } else if let Some(mark) = base_marks.get(addr) {
                if mark.is_valid() {
                    let s = biguint_ratio_f64(&mark.num, &mark.den);
                    if s.is_finite() && (1e-100..=1e100).contains(&s) {
                        token_seed_scales[tid] = s;
                    }
                }
            }
        }
        session.set_token_seed_scales(token_seed_scales);
        // Register optional 2-Pool-Core mask separately (`P0-04`): applied ONLY when `!allow_repeated_pools`.
        session.set_two_pool_core_alive(core_alive);

        // Seed caller hubs FIRST, then automatically fill up to 48 top core liquidity hubs
        // (matching `FrozenClosureTable`'s `PRECOMPUTED_UB2_MAX_HUBS`!) so dense `ub2`/`ub3`
        // bounds and `DeepTargetBounds::successors` cover WETH, USDC, USDT, DAI, WBTC, etc.
        let mut hub_ids: Vec<u32> = Vec::with_capacity(48);
        let mut hub_seen: FxHashSet<u32> = FxHashSet::default();
        for addr in &input.initial_hub_tokens {
            if let Some(&tid) = token_addr_to_id.get(addr) {
                if hub_seen.insert(tid) {
                    hub_ids.push(tid);
                }
            }
        }
        if hub_ids.len() < 48 {
            let mut ranked_hubs: Vec<(usize, u32)> = token_live_pools
                .iter()
                .enumerate()
                .filter_map(|(tid, pools)| {
                    let deg = pools.len();
                    (deg >= 2).then_some((deg, tid as u32))
                })
                .collect();
            ranked_hubs.sort_unstable_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
            for (_, tid) in ranked_hubs {
                if hub_ids.len() >= 48 {
                    break;
                }
                if hub_seen.insert(tid) {
                    hub_ids.push(tid);
                }
            }
        }

        let closure = Arc::new(FrozenClosureTable::build(
            &session,
            &hub_ids,
            input.allow_protocol_repeats,
            5,
        )?);
        let base_revision = session.base_revision();
        let initial_eff = Arc::new(EffectiveClosureState::new(
            1,
            base_revision,
            closure,
            Arc::new(FxHashSet::default()),
            Arc::new(FxHashMap::default()),
        ));
        session.store_effective_state(initial_eff);
        let effective_state = session.effective_state_handle();

        let mut base_disabled_and_standby = input.base_disabled_edge_ids.clone();
        base_disabled_and_standby.extend(standby_edge_ids.iter().cloned());
        let base_disabled_and_standby = Arc::new(base_disabled_and_standby);

        Ok(Self {
            base_revision,
            static_topology: input.static_topology,
            topology_index,
            edge_id_to_slot,
            slot_to_edge_id,
            edge_specs: input.edges,
            token_addrs,
            token_addr_to_id,
            pools_len,
            base_quotes: input.base_quotes,
            base_marks,
            base_disabled_edge_ids: input.base_disabled_edge_ids,
            standby_edge_ids,
            base_disabled_and_standby,
            public_quote_edge_ids: input.public_quote_edge_ids,
            weth_address: input.weth_address,
            session: Arc::new(RwLock::new(session)),
            effective_state,
            overlay_cache: RwLock::new(UnifiedOverlayCache {
                base_revision,
                entries: FxHashMap::default(),
            }),
        })
    }

    /// Returns true if `edge_id` is in the block-level immutable `base_disabled_edge_ids ∪ standby_edge_ids`.
    #[inline]
    pub fn is_base_disabled_or_standby(&self, edge_id: &str) -> bool {
        self.base_disabled_and_standby.contains(edge_id)
    }

    #[inline]
    pub fn base_revision(&self) -> u64 {
        self.base_revision
    }

    #[inline]
    pub fn static_topology(&self) -> Option<&Arc<StaticTopology>> {
        self.static_topology.as_ref()
    }

    #[inline]
    pub fn topology_index(&self) -> &EdgeTopologyIndex {
        &self.topology_index
    }

    #[inline]
    pub fn edge_slot(&self, edge_id: &str) -> Option<u32> {
        self.edge_id_to_slot.get(edge_id).copied()
    }

    #[inline]
    pub fn slot_edge_id(&self, slot: u32) -> Option<&str> {
        self.slot_to_edge_id.get(slot as usize).map(String::as_str)
    }

    #[inline]
    pub fn edge_spec(&self, slot: u32) -> Option<&UnifiedEdgeSpec> {
        self.edge_specs.get(slot as usize)
    }

    #[inline]
    pub fn token_id(&self, addr: &Address) -> Option<u32> {
        self.token_addr_to_id.get(addr).copied()
    }

    #[inline]
    pub fn token_addr(&self, id: u32) -> Option<Address> {
        self.token_addrs.get(id as usize).copied()
    }

    #[inline]
    pub fn funding_token_ids(&self, addrs: &[Address]) -> Vec<u32> {
        let mut out = Vec::with_capacity(addrs.len());
        let mut seen = HashSet::with_capacity(addrs.len());
        for addr in addrs {
            if let Some(tid) = self.token_id(addr) {
                if seen.insert(tid) {
                    out.push(tid);
                }
            }
        }
        out
    }

    #[inline]
    pub fn base_quote(&self, edge_id: &str) -> Option<(U256, U256)> {
        self.base_quotes.get(edge_id).copied()
    }

    #[inline]
    pub fn base_quotes(&self) -> &HashMap<String, (U256, U256)> {
        &self.base_quotes
    }

    #[inline]
    pub fn base_marks(&self) -> &BTreeMap<Address, TokenMarkRate> {
        &self.base_marks
    }

    #[inline]
    pub fn standby_edge_ids(&self) -> &BTreeSet<String> {
        &self.standby_edge_ids
    }

    #[inline]
    pub fn base_disabled_edge_ids(&self) -> &BTreeSet<String> {
        &self.base_disabled_edge_ids
    }

    #[inline]
    pub fn weth_address(&self) -> Address {
        self.weth_address
    }

    #[inline]
    pub fn edge_count(&self) -> usize {
        self.edge_specs.len()
    }

    #[inline]
    pub fn token_count(&self) -> usize {
        self.token_addrs.len()
    }

    #[inline]
    pub fn pool_count(&self) -> usize {
        self.pools_len
    }

    #[inline]
    pub fn session(&self) -> &Arc<JointDfsSessionHandle> {
        &self.session
    }

    /// Lock-free load of the SINGLE authoritative `EffectiveClosureState` (`ArcSwap`, ~1 ns, `P0-06`).
    #[inline]
    pub(crate) fn load_effective_state(&self) -> Option<Arc<EffectiveClosureState>> {
        let guard = self.effective_state.load();
        let eff = guard.as_ref().as_ref()?;
        if eff.base_revision == self.base_revision {
            Some(Arc::clone(eff))
        } else {
            None
        }
    }

    /// Lock-free load of the current `FrozenClosureTable` from the SINGLE authoritative `ArcSwap` (~1 ns).
    #[inline]
    pub fn load_closure(&self) -> Option<Arc<FrozenClosureTable>> {
        self.load_effective_state()
            .map(|eff| Arc::clone(&eff.closure_two_pool_core))
    }

    /// Ensures the SINGLE authoritative `EffectiveClosureState` satisfies `allow_protocol_repeats`
    /// and returns the matching `FrozenClosureTable` for `allow_repeated_pools` (`P0-04`, `P0-06`).
    pub(crate) fn ensure_closure_for_query(
        &self,
        allow_protocol_repeats: bool,
        allow_repeated_pools: bool,
    ) -> Result<(Arc<EffectiveClosureState>, Arc<FrozenClosureTable>), String> {
        if let Some(existing) = self.load_effective_state() {
            if existing.allow_protocol_repeats || !allow_protocol_repeats {
                let guard = self.session.read().unwrap_or_else(|e| e.into_inner());
                let closure = existing.closure_for_query(&guard, allow_repeated_pools)?;
                return Ok((existing, closure));
            }
        }
        let guard = self.session.read().unwrap_or_else(|e| e.into_inner());
        let _merge_guard = guard.lock_effective_state_merge();
        let eff = loop {
            let expected_arc = guard.load_effective_state_arc();
            let prev = expected_arc
                .as_ref()
                .as_ref()
                .filter(|e| e.base_revision == self.base_revision);
            if let Some(existing) = prev {
                if existing.allow_protocol_repeats || !allow_protocol_repeats {
                    break Arc::clone(existing);
                }
            }
            let hub_tokens: Vec<u32> = prev
                .map(|e| e.closure_two_pool_core.hub_tokens().to_vec())
                .unwrap_or_else(|| self.token_id(&self.weth_address).into_iter().collect());
            let (prev_gen, prev_dis, prev_patched) = match prev {
                Some(e) => (
                    e.generation,
                    Arc::clone(&e.disabled_slots),
                    Arc::clone(&e.patched_quotes),
                ),
                None => (
                    0u64,
                    Arc::new(FxHashSet::default()),
                    Arc::new(FxHashMap::default()),
                ),
            };
            let rebuilt = Arc::new(FrozenClosureTable::build_with_self_heal_hot(
                &guard,
                &hub_tokens,
                allow_protocol_repeats,
                5,
                &prev_dis,
                &prev_patched,
                true,
            )?);
            let candidate = Arc::new(EffectiveClosureState::new(
                prev_gen.wrapping_add(1),
                self.base_revision,
                rebuilt,
                prev_dis,
                prev_patched,
            ));
            if guard.compare_and_swap_effective_state(&expected_arc, Arc::clone(&candidate)) {
                break candidate;
            }
        };
        let closure = eff.closure_for_query(&guard, allow_repeated_pools)?;
        Ok((eff, closure))
    }

    /// Ensures a `FrozenClosureTable` is available satisfying `allow_protocol_repeats` (R-02:
    /// NEVER triggers `covers_all_hubs` 11ms rebuilds for long-tail tokens!).
    pub fn ensure_closure(
        &self,
        allow_protocol_repeats: bool,
    ) -> Result<Arc<FrozenClosureTable>, String> {
        let (_, closure) = self.ensure_closure_for_query(allow_protocol_repeats, false)?;
        Ok(closure)
    }

    /// R-22 + P0-06: Recomputes `FrozenClosureTable` upper bounds strictly on `BULK_POOL` under
    /// `self.session.read()` (ZERO hot-thread write-lock stall!) and atomically swaps the SINGLE
    /// shared `ArcSwap<EffectiveClosureState>` in `~100 ns` so BOTH `UnifiedEnumTable` AND
    /// `JointSessionState` read the exact same self-healed generation!
    pub fn refresh_upper_bounds_on_bulk_pool(
        &self,
        disabled_edge_ids: &BTreeSet<String>,
        downgraded_quotes: &HashMap<String, (U256, U256)>,
    ) -> bool {
        if disabled_edge_ids.is_empty() && downgraded_quotes.is_empty() {
            return false;
        }
        let mut disabled_slots: HashSet<u32> = HashSet::with_capacity(disabled_edge_ids.len());
        for eid in disabled_edge_ids {
            if let Some(slot) = self.edge_slot(eid) {
                disabled_slots.insert(slot);
            }
        }
        let mut patched_quotes: HashMap<u32, (BigUint, BigUint)> =
            HashMap::with_capacity(downgraded_quotes.len());
        for (eid, &(amt_in, amt_out)) in downgraded_quotes {
            if amt_in.is_zero() || amt_out.is_zero() {
                continue;
            }
            if let Some(slot) = self.edge_slot(eid) {
                patched_quotes.insert(slot, (u256_to_biguint(amt_out), u256_to_biguint(amt_in)));
            }
        }
        if disabled_slots.is_empty() && patched_quotes.is_empty() {
            return false;
        }

        let guard = self.session.read().unwrap_or_else(|e| e.into_inner());
        guard.refresh_frozen_closure_with_self_heal(&disabled_slots, &patched_quotes)
    }

    /// Stage 3: Builds a zero-copy incremental [`FrameOverlayLayer`] over this immutable base table:
    /// 1. Enforces R-13 `effective_disabled` blocking (`withdrawn`, `suppressed_ever_priced_diff`,
    ///    `standby_only`, `self_heal_disabled`) without poisoning healthy base public pools (`POOL_U1`).
    /// 2. Resolves active/passive conflicts so fresh R2 overlays are NEVER overwritten by stale base
    ///    or passive quotes.
    /// 3. Preserves exact `0 wei` `(amount_in, amount_out)` on every admitted edge.
    /// 4. Builds `out_bloom / in_bloom / edge_bloom` + per-token `Arc<TokenAdjOverride>` over the
    ///    immutable base `CsrAdj` (zero cloning of untouched tokens!).
    pub fn build_frame_overlay(
        &self,
        input: &FrameOverlayInput,
    ) -> Result<FrameOverlayLayer, String> {
        let mut active_positive_quotes: Vec<EdgeQuote> =
            Vec::with_capacity(input.active_quotes.len());
        let mut active_edge_set: BTreeSet<String> = BTreeSet::new();
        let mut active_zero_ids: Vec<String> = Vec::new();
        for q in &input.active_quotes {
            if q.is_positive() {
                active_edge_set.insert(q.edge_id.clone());
                active_positive_quotes.push(q.clone());
            } else {
                active_zero_ids.push(q.edge_id.clone());
            }
        }

        // Step 1: R-13 effective_disabled computation.
        // Explicit hard-blocked edges (withdrawn, suppressed_ever_priced_diff, raw_disabled)
        // ALWAYS win even if present in stale snapshots, whereas sibling expansion preserves
        // fresh positive quotes on other edges of the same pool (P0-C2).
        let mut explicit_hard_disabled: BTreeSet<String> = BTreeSet::new();
        explicit_hard_disabled.extend(input.withdrawn_edge_ids.iter().cloned());
        explicit_hard_disabled.extend(input.suppressed_ever_priced_diff_edge_ids.iter().cloned());
        explicit_hard_disabled.extend(input.raw_disabled_edge_ids.iter().cloned());
        for zid in &active_zero_ids {
            explicit_hard_disabled.insert(zid.clone());
        }

        let mut effective_disabled = expand_disabled_edges_preserving_fresh_quotes(
            &self.topology_index,
            &explicit_hard_disabled,
            &active_positive_quotes,
            input.include_execution_resources,
        );
        // Self-heal disabled edges (both per-frame AND active table self-heal generation `P0-06`)
        // remain blocked unless this frame received a fresh positive active R2 quote that is NOT
        // explicitly withdrawn/raw-disabled.
        for eid in &input.self_heal_disabled_edge_ids {
            if !active_edge_set.contains(eid) || explicit_hard_disabled.contains(eid) {
                effective_disabled.insert(eid.clone());
            }
        }
        if let Some(eff_state) = self.load_effective_state() {
            for &slot in eff_state.disabled_slots.iter() {
                if let Some(eid) = self.slot_edge_id(slot) {
                    if !active_edge_set.contains(eid) || explicit_hard_disabled.contains(eid) {
                        effective_disabled.insert(eid.to_string());
                    }
                }
            }
        }
        // R-13: Base disabled and dormant standby edges ALREADY have `has_value == false` in
        // `JointSessionState::edges()` and are referenced O(1) via `self.base_disabled_and_standby`.
        // Only project passive quotes that touch `base_disabled_and_standby` into dynamic
        // `effective_disabled` so `filter_passive_edges_against_active` drops them identically as
        // `DroppedDisabled` without cloning tens of thousands of base-disabled `String`s per frame!
        for q in &input.passive_quotes {
            if self.base_disabled_and_standby.contains(&q.edge_id)
                && (!active_edge_set.contains(&q.edge_id)
                    || explicit_hard_disabled.contains(&q.edge_id))
            {
                effective_disabled.insert(q.edge_id.clone());
            }
        }

        // Step 2: Passive conflict filtering against active R2 edges (`filter_passive_edges_against_active`).
        let pfilter = filter_passive_edges_against_active(
            &self.topology_index,
            &active_edge_set,
            &input.passive_quotes,
            &effective_disabled,
        );
        let effective_disabled = pfilter.disabled_after_passive;

        // Step 3: Build incident base quotes slice ONLY when any touched overlay token lacks a base mark
        // (O(deg(unmarked_tokens)), avoiding an O(|E|) scan over 178k base edges per hot frame!).
        let mut unmarked_incident_tokens: Vec<u32> = Vec::new();
        let mut seen_unmarked: HashSet<Address> = HashSet::new();
        for q in active_positive_quotes.iter().chain(pfilter.admitted.iter()) {
            if let Some(rec) = self.topology_index.get_edge(&q.edge_id) {
                for tok in [rec.token_in, rec.token_out] {
                    if !self.base_marks.contains_key(&tok) && seen_unmarked.insert(tok) {
                        if let Some(tid) = self.token_id(&tok) {
                            unmarked_incident_tokens.push(tid);
                        }
                    }
                }
            }
        }
        let extra_marks = if unmarked_incident_tokens.is_empty() {
            BTreeMap::new()
        } else {
            let guard = self.session.read().unwrap_or_else(|e| e.into_inner());
            let mut incident_base_quotes: Vec<EdgeQuote> = Vec::new();
            let mut seen_slots: HashSet<u32> = HashSet::new();
            for tid in unmarked_incident_tokens {
                let t = tid as usize;
                if let Some(outs) = guard.all_out().get(t) {
                    for &slot in outs {
                        if seen_slots.insert(slot) {
                            if let Some(eid) = self.slot_edge_id(slot) {
                                if self.base_disabled_and_standby.contains(eid)
                                    && !active_edge_set.contains(eid)
                                {
                                    continue;
                                }
                                if let Some(&(amt_in, amt_out)) = self.base_quotes.get(eid) {
                                    incident_base_quotes.push(EdgeQuote::new(eid, amt_in, amt_out));
                                }
                            }
                        }
                    }
                }
                if let Some(ins) = guard.all_in().get(t) {
                    for &slot in ins {
                        if seen_slots.insert(slot) {
                            if let Some(eid) = self.slot_edge_id(slot) {
                                if self.base_disabled_and_standby.contains(eid)
                                    && !active_edge_set.contains(eid)
                                {
                                    continue;
                                }
                                if let Some(&(amt_in, amt_out)) = self.base_quotes.get(eid) {
                                    incident_base_quotes.push(EdgeQuote::new(eid, amt_in, amt_out));
                                }
                            }
                        }
                    }
                }
            }
            drop(guard);
            derive_bidirectional_extra_marks(
                &self.topology_index,
                &self.base_marks,
                &active_positive_quotes,
                &incident_base_quotes,
                &effective_disabled,
                &self.public_quote_edge_ids,
            )
        };

        // Step 4: Evaluate active + passive quotes -> exact 0-wei AdmittedOverlayEdge + enumTable facts.
        let mut enum_table_facts: Vec<RecordedEnumTableEdgeFact> = Vec::with_capacity(
            input.active_quotes.len()
                + pfilter.admitted.len()
                + pfilter.dropped_conflict_active.len()
                + pfilter.dropped_disabled.len()
                + pfilter.dropped_zero_quote.len(),
        );
        let mut admitted_edges: Vec<AdmittedOverlayEdge> =
            Vec::with_capacity(active_positive_quotes.len() + pfilter.admitted.len());
        let mut admitted_by_edge_id: HashMap<String, usize> =
            HashMap::with_capacity(active_positive_quotes.len() + pfilter.admitted.len());
        let mut active_quote_map: HashMap<String, (U256, U256)> =
            HashMap::with_capacity(active_positive_quotes.len());
        let mut touched_instance_keys: HashSet<String> = HashSet::new();

        for (role, role_mask, quotes) in [
            (RecordedEnumTableRole::Active, 1u8, input.active_quotes.as_slice()),
            (RecordedEnumTableRole::Passive, 2u8, pfilter.admitted.as_slice()),
        ] {
            for q in quotes {
                if role_mask == 1 && q.is_positive() && !effective_disabled.contains(&q.edge_id) {
                    active_quote_map.insert(q.edge_id.clone(), (q.amount_in, q.amount_out));
                }
                if let Some(rec) = self.topology_index.get_edge(&q.edge_id) {
                    touched_instance_keys.insert(rec.instance_key.clone());
                }
                let slot_opt = self.edge_slot(&q.edge_id);
                let val_status = evaluate_overlay_edge_valuation(
                    &self.topology_index,
                    q,
                    slot_opt.is_some(),
                    &effective_disabled,
                    self.base_quotes.get(&q.edge_id).copied(),
                    &self.base_marks,
                    &extra_marks,
                );
                let (rec_status, improved_opt) = match &val_status {
                    EdgeValuationStatus::Admitted { improved, .. } => {
                        (RecordedEnumTableStatus::Admitted, Some(*improved))
                    }
                    EdgeValuationStatus::DroppedDisabled => {
                        (RecordedEnumTableStatus::DroppedDisabled, None)
                    }
                    EdgeValuationStatus::DroppedNoSlot => {
                        (RecordedEnumTableStatus::DroppedNoSlot, None)
                    }
                    EdgeValuationStatus::DroppedUnvalued { improved } => {
                        (RecordedEnumTableStatus::DroppedUnvalued, Some(*improved))
                    }
                    EdgeValuationStatus::DroppedConflictActive => {
                        (RecordedEnumTableStatus::DroppedConflictActive, None)
                    }
                    EdgeValuationStatus::DroppedZeroQuote => {
                        (RecordedEnumTableStatus::DroppedZeroQuote, None)
                    }
                };
                enum_table_facts.push(RecordedEnumTableEdgeFact {
                    edge_id: q.edge_id.clone(),
                    role,
                    status: rec_status,
                    improved: improved_opt,
                });

                if let (
                    Some(slot),
                    EdgeValuationStatus::Admitted {
                        val_num,
                        val_den,
                        val_float,
                        quote_float,
                        improved,
                    },
                ) = (slot_opt, val_status)
                {
                    let idx = admitted_edges.len();
                    admitted_by_edge_id.insert(q.edge_id.clone(), idx);
                    admitted_edges.push(AdmittedOverlayEdge {
                        slot,
                        edge_id: q.edge_id.clone(),
                        role_mask,
                        amount_in: q.amount_in,
                        amount_out: q.amount_out,
                        rate_num: u256_to_biguint(q.amount_out),
                        rate_den: u256_to_biguint(q.amount_in),
                        val_num,
                        val_den,
                        val_float,
                        quote_float,
                        improved,
                    });
                }
            }
        }

        for (status, list) in [
            (
                RecordedEnumTableStatus::DroppedConflictActive,
                &pfilter.dropped_conflict_active,
            ),
            (
                RecordedEnumTableStatus::DroppedDisabled,
                &pfilter.dropped_disabled,
            ),
            (
                RecordedEnumTableStatus::DroppedZeroQuote,
                &pfilter.dropped_zero_quote,
            ),
        ] {
            for eid in list {
                enum_table_facts.push(RecordedEnumTableEdgeFact {
                    edge_id: eid.clone(),
                    role: RecordedEnumTableRole::Passive,
                    status,
                    improved: None,
                });
            }
        }

        let admitted_slot_set: HashSet<u32> = admitted_edges.iter().map(|e| e.slot).collect();
        let mut disabled_slots: Vec<u32> = {
            let guard = self.session.read().unwrap_or_else(|e| e.into_inner());
            let base_edges = guard.edges();
            let slot_active = guard.slot_active();
            effective_disabled
                .iter()
                .filter_map(|eid| self.edge_slot(eid))
                .filter(|&slot| {
                    let idx = slot as usize;
                    !admitted_slot_set.contains(&slot)
                        && idx < base_edges.len()
                        && slot_active[idx]
                        && base_edges[idx].has_value
                })
                .collect()
        };
        disabled_slots.sort_unstable();
        disabled_slots.dedup();

        // Step 5: Zero-copy incremental `out_bloom / in_bloom + TokenAdjOverride` layering
        // over the immutable base `CsrAdj` (only tokens touched by admitted or newly disabled
        // overlay edges receive a `TokenAdjOverride`!).
        let (edge_bloom, out_bloom, in_bloom, outgoing_overrides, incoming_overrides) =
            self.build_bloom_and_adj_overrides(&admitted_edges, &disabled_slots);

        Ok(FrameOverlayLayer {
            base_revision: self.base_revision,
            effective_disabled,
            base_disabled_and_standby: Arc::clone(&self.base_disabled_and_standby),
            disabled_slots,
            extra_marks,
            admitted_edges,
            admitted_by_edge_id,
            active_quote_map,
            touched_instance_keys,
            enum_table_facts,
            has_passive: !pfilter.admitted.is_empty(),
            edge_bloom,
            out_bloom,
            in_bloom,
            outgoing_overrides,
            incoming_overrides,
        })
    }

    fn build_bloom_and_adj_overrides(
        &self,
        admitted_edges: &[AdmittedOverlayEdge],
        disabled_slots: &[u32],
    ) -> BloomAndAdjOverrides {
        let mut edge_bloom = OverlayBloom256::default();
        let mut out_bloom = OverlayBloom256::default();
        let mut in_bloom = OverlayBloom256::default();

        let guard = self.session.read().unwrap_or_else(|e| e.into_inner());
        let base_edges = guard.edges();
        let slot_active = guard.slot_active();

        // Map slot -> Option<(val_float, val_exact, quote_float)> (`None` = disabled)
        let mut touched_slots: FxHashMap<u32, Option<(f64, u8, f64)>> =
            FxHashMap::with_capacity_and_hasher(
                admitted_edges.len() + disabled_slots.len(),
                Default::default(),
            );
        let mut dirty_out_tokens: FxHashMap<u32, Vec<u32>> = FxHashMap::default();
        let mut dirty_in_tokens: FxHashMap<u32, Vec<u32>> = FxHashMap::default();

        for &slot in disabled_slots {
            let idx = slot as usize;
            if idx >= base_edges.len() || !slot_active[idx] {
                continue;
            }
            // Only dirty adjacency if the base edge actually had a value in base CSR.
            if !base_edges[idx].has_value {
                continue;
            }
            if touched_slots.insert(slot, None).is_none() {
                edge_bloom.insert(idx);
                let e = &base_edges[idx];
                dirty_out_tokens.entry(e.from).or_default().push(slot);
                dirty_in_tokens.entry(e.to).or_default().push(slot);
            }
        }
        for adm in admitted_edges {
            let idx = adm.slot as usize;
            if idx >= base_edges.len() || !slot_active[idx] {
                continue;
            }
            let val_exact = u8::from(!adm.val_float.is_finite() || adm.val_float <= 0.0);
            let is_new = touched_slots
                .insert(adm.slot, Some((adm.val_float, val_exact, adm.quote_float)))
                .is_none();
            if is_new {
                edge_bloom.insert(idx);
                let e = &base_edges[idx];
                dirty_out_tokens.entry(e.from).or_default().push(adm.slot);
                dirty_in_tokens.entry(e.to).or_default().push(adm.slot);
            }
        }

        let mut outgoing_overrides: FxHashMap<u32, Arc<TokenAdjOverride>> =
            FxHashMap::with_capacity_and_hasher(dirty_out_tokens.len(), Default::default());
        let mut incoming_overrides: FxHashMap<u32, Arc<TokenAdjOverride>> =
            FxHashMap::with_capacity_and_hasher(dirty_in_tokens.len(), Default::default());
        let mut new_cache_entries: Vec<((bool, u32), CachedUnifiedTokOverride)> = Vec::new();

        let build_sig = |slots: &mut Vec<u32>| -> (u64, Vec<OverlayTokSigEntry>) {
            slots.sort_unstable();
            slots.dedup();
            let mut hasher = FxHasher::default();
            let mut entries = Vec::with_capacity(slots.len());
            for &s in slots.iter() {
                let (active, val_bits, quote_bits) = match touched_slots.get(&s).copied().flatten()
                {
                    Some((vf, _, qf)) => (true, vf.to_bits(), qf.to_bits()),
                    None => (false, 0u64, 0u64),
                };
                hasher.write_u32(s);
                hasher.write_u8(u8::from(active));
                hasher.write_u64(val_bits);
                hasher.write_u64(quote_bits);
                entries.push(OverlayTokSigEntry {
                    slot: s,
                    active,
                    val_bits,
                    quote_bits,
                });
            }
            (hasher.finish(), entries)
        };

        let build_dir_override = |tok: u32, rev: bool| -> Arc<TokenAdjOverride> {
            let all_ids = if rev {
                &guard.all_in()[tok as usize]
            } else {
                &guard.all_out()[tok as usize]
            };
            let mut items: Vec<(CsrStep, f64, u8, f64)> = Vec::with_capacity(all_ids.len());
            for &eid in all_ids {
                let idx = eid as usize;
                if idx >= base_edges.len() || !slot_active[idx] {
                    continue;
                }
                let e = &base_edges[idx];
                let (active, vf, vex, qf) = match touched_slots.get(&eid).copied() {
                    Some(Some((v, ve, q))) => (true, v, ve, q),
                    Some(None) => (false, 0.0, 0, 0.0),
                    None => (e.has_value, e.val_float, u8::from(e.val_exact_only), e.quote_float),
                };
                if !active {
                    continue;
                }
                items.push((
                    CsrStep {
                        next_tok: if rev { e.from } else { e.to },
                        pool: e.pool,
                        id: eid,
                    },
                    vf,
                    vex,
                    qf,
                ));
            }
            // Pre-sort descending by rate/value (exact-only first, deterministic tie-break on id).
            items.sort_unstable_by(|a, b| {
                let qa = if a.3.is_finite() && a.3 > 0.0 {
                    a.3
                } else {
                    f64::INFINITY
                };
                let qb = if b.3.is_finite() && b.3 > 0.0 {
                    b.3
                } else {
                    f64::INFINITY
                };
                qb.total_cmp(&qa).then_with(|| a.0.id.cmp(&b.0.id))
            });
            let mut steps = Vec::with_capacity(items.len());
            let mut val_float = Vec::with_capacity(items.len());
            let mut val_exact = Vec::with_capacity(items.len());
            for (st, vf, vex, _) in items {
                steps.push(st);
                val_float.push(vf);
                val_exact.push(vex);
            }
            Arc::new(TokenAdjOverride {
                steps,
                val_float,
                val_exact,
            })
        };

        {
            let cache_read = self.overlay_cache.read().ok();
            let rev_ok = cache_read
                .as_ref()
                .is_some_and(|c| c.base_revision == self.base_revision);

            for (tok, mut slots) in dirty_out_tokens {
                let (sig_hash, entries) = build_sig(&mut slots);
                let hit = if rev_ok {
                    cache_read
                        .as_ref()
                        .and_then(|c| c.entries.get(&(false, tok)))
                        .filter(|e| e.sig_hash == sig_hash && e.entries == entries)
                        .map(|e| Arc::clone(&e.adj))
                } else {
                    None
                };
                let adj = match hit {
                    Some(cached) => cached,
                    None => {
                        let built = build_dir_override(tok, false);
                        new_cache_entries.push((
                            (false, tok),
                            CachedUnifiedTokOverride {
                                sig_hash,
                                entries,
                                adj: Arc::clone(&built),
                            },
                        ));
                        built
                    }
                };
                outgoing_overrides.insert(tok, adj);
                out_bloom.insert(tok as usize);
            }

            for (tok, mut slots) in dirty_in_tokens {
                let (sig_hash, entries) = build_sig(&mut slots);
                let hit = if rev_ok {
                    cache_read
                        .as_ref()
                        .and_then(|c| c.entries.get(&(true, tok)))
                        .filter(|e| e.sig_hash == sig_hash && e.entries == entries)
                        .map(|e| Arc::clone(&e.adj))
                } else {
                    None
                };
                let adj = match hit {
                    Some(cached) => cached,
                    None => {
                        let built = build_dir_override(tok, true);
                        new_cache_entries.push((
                            (true, tok),
                            CachedUnifiedTokOverride {
                                sig_hash,
                                entries,
                                adj: Arc::clone(&built),
                            },
                        ));
                        built
                    }
                };
                incoming_overrides.insert(tok, adj);
                in_bloom.insert(tok as usize);
            }
        }

        if !new_cache_entries.is_empty() {
            if let Ok(mut cache_write) = self.overlay_cache.write() {
                if cache_write.base_revision != self.base_revision {
                    cache_write.base_revision = self.base_revision;
                    cache_write.entries.clear();
                }
                if cache_write.entries.len() + new_cache_entries.len()
                    > MAX_UNIFIED_OVERLAY_CACHE_ENTRIES
                {
                    cache_write.entries.clear();
                }
                for (k, v) in new_cache_entries {
                    cache_write.entries.insert(k, v);
                }
            }
        }

        (
            edge_bloom,
            out_bloom,
            in_bloom,
            outgoing_overrides,
            incoming_overrides,
        )
    }

    /// Reads the effective outgoing/incoming edge slot IDs for `tok_id` under `overlay`
    /// using the 1-cycle `out_bloom / in_bloom` + `TokenAdjOverride` path with zero copy
    /// of untouched base CSR rows.
    pub fn effective_adj_edge_ids(
        &self,
        reverse: bool,
        tok_id: u32,
        overlay: Option<&FrameOverlayLayer>,
    ) -> Vec<u32> {
        if let Some(ov) = overlay {
            let (bloom, map) = if reverse {
                (&ov.in_bloom, &ov.incoming_overrides)
            } else {
                (&ov.out_bloom, &ov.outgoing_overrides)
            };
            if bloom.may_contain(tok_id as usize) {
                if let Some(overridden) = map.get(&tok_id) {
                    return overridden.steps.iter().map(|s| s.id).collect();
                }
            }
        }
        let guard = self.session.read().unwrap_or_else(|e| e.into_inner());
        let csr = if reverse {
            guard.incoming_csr()
        } else {
            guard.outgoing_csr()
        };
        let tok = tok_id as usize;
        if tok + 1 >= csr.offsets.len() {
            return Vec::new();
        }
        let range = csr.range(tok);
        csr.steps[range].iter().map(|s| s.id).collect()
    }

    /// Computes exact spread in basis points from rational `(num, den)`.
    #[inline]
    pub fn spread_bps_from_ratio(num: &BigUint, den: &BigUint) -> f64 {
        if den.bits() == 0 || num <= den {
            return 0.0;
        }
        let diff = (num - den) * BigUint::from(10_000u32);
        let bps = biguint_ratio_f64(&diff, den);
        if bps.is_finite() {
            bps
        } else {
            f64::MAX
        }
    }
}

/// Exact fixed-point lossless 2-Pool-Core peeling over directed conversion edges.
///
/// A token `v` survives iff among currently alive conversion edges there exists either:
/// - two resource-disjoint self-loops on `v`, OR
/// - an incoming edge `e_in` (`u -> v`) and an outgoing edge `e_out` (`v -> w`) whose
///   physical/conflict pool resource sets are strictly disjoint.
///
/// 100% lossless for every simple cycle of length `>= 2` with `allow_repeated_pools == false`
/// (including `allow_protocol_repeats` 4-hop ERC-4626 cycles and dynamic R2 overlays).
fn compute_lossless_two_pool_core(
    from_vec: &[u32],
    to_vec: &[u32],
    pool_vec: &[u32],
    extra_offsets: &[u32],
    extra_pools: &[u32],
    specs: &[UnifiedEdgeSpec],
    tokens_len: usize,
) -> Vec<bool> {
    let m = specs.len();
    let mut edge_alive = vec![false; m];
    if m == 0 || tokens_len == 0 {
        return edge_alive;
    }

    let mut in_edges: Vec<Vec<usize>> = vec![Vec::new(); tokens_len];
    let mut out_edges: Vec<Vec<usize>> = vec![Vec::new(); tokens_len];
    let mut self_edges: Vec<Vec<usize>> = vec![Vec::new(); tokens_len];

    for (i, spec) in specs.iter().enumerate() {
        if !spec.conversion {
            continue;
        }
        edge_alive[i] = true;
        let u = from_vec[i] as usize;
        let v = to_vec[i] as usize;
        if u == v {
            self_edges[u].push(i);
        } else {
            out_edges[u].push(i);
            in_edges[v].push(i);
        }
    }

    let edges_overlap = |a: usize, b: usize| -> bool {
        let pa = pool_vec[a];
        let pb = pool_vec[b];
        if pa == pb {
            return true;
        }
        let ea_s = extra_offsets[a] as usize;
        let ea_e = extra_offsets[a + 1] as usize;
        let eb_s = extra_offsets[b] as usize;
        let eb_e = extra_offsets[b + 1] as usize;
        if ea_s == ea_e && eb_s == eb_e {
            return false;
        }
        let ea = &extra_pools[ea_s..ea_e];
        let eb = &extra_pools[eb_s..eb_e];
        if ea.contains(&pb) || eb.contains(&pa) {
            return true;
        }
        ea.iter().any(|r| eb.contains(r))
    };

    let mut token_alive = vec![true; tokens_len];
    let mut witness_a: Vec<usize> = vec![usize::MAX; tokens_len];
    let mut witness_b: Vec<usize> = vec![usize::MAX; tokens_len];

    let check_survives = |v: usize,
                          edge_alive: &[bool],
                          witness_a: &mut [usize],
                          witness_b: &mut [usize]|
     -> bool {
        let wa = witness_a[v];
        let wb = witness_b[v];
        if wa != usize::MAX && wb != usize::MAX && edge_alive[wa] && edge_alive[wb] {
            return true;
        }
        let selfs = &self_edges[v];
        if selfs.len() >= 2 {
            for (i, &s1) in selfs.iter().enumerate() {
                if !edge_alive[s1] {
                    continue;
                }
                for &s2 in &selfs[(i + 1)..] {
                    if edge_alive[s2] && !edges_overlap(s1, s2) {
                        witness_a[v] = s1;
                        witness_b[v] = s2;
                        return true;
                    }
                }
            }
        }
        let ins = &in_edges[v];
        let outs = &out_edges[v];
        if ins.is_empty() || outs.is_empty() {
            return false;
        }
        // Fast O(deg) witness search: test first live incoming edge against all live outgoing,
        // then first live outgoing against all live incoming (covers 99.9% of single-resource pools!).
        let mut first_in = usize::MAX;
        for &ei in ins {
            if edge_alive[ei] {
                first_in = ei;
                break;
            }
        }
        if first_in == usize::MAX {
            return false;
        }
        let mut first_out = usize::MAX;
        for &eo in outs {
            if !edge_alive[eo] {
                continue;
            }
            if first_out == usize::MAX {
                first_out = eo;
            }
            if !edges_overlap(first_in, eo) {
                witness_a[v] = first_in;
                witness_b[v] = eo;
                return true;
            }
        }
        if first_out == usize::MAX {
            return false;
        }
        for &ei in ins {
            if ei != first_in && edge_alive[ei] && !edges_overlap(ei, first_out) {
                witness_a[v] = ei;
                witness_b[v] = first_out;
                return true;
            }
        }
        // Slow fallback only if multi-resource edges overlap both first_in and first_out.
        for &ei in ins {
            if ei == first_in || !edge_alive[ei] {
                continue;
            }
            for &eo in outs {
                if eo == first_out || !edge_alive[eo] {
                    continue;
                }
                if !edges_overlap(ei, eo) {
                    witness_a[v] = ei;
                    witness_b[v] = eo;
                    return true;
                }
            }
        }
        false
    };

    let mut queue: std::collections::VecDeque<usize> = (0..tokens_len).collect();
    let mut in_queue = vec![true; tokens_len];

    while let Some(v) = queue.pop_front() {
        in_queue[v] = false;
        if !token_alive[v] {
            continue;
        }
        if !check_survives(v, &edge_alive, &mut witness_a, &mut witness_b) {
            token_alive[v] = false;
            for &s in &self_edges[v] {
                edge_alive[s] = false;
            }
            for &ei in &in_edges[v] {
                if edge_alive[ei] {
                    edge_alive[ei] = false;
                    let u = from_vec[ei] as usize;
                    if token_alive[u] && !in_queue[u] {
                        in_queue[u] = true;
                        queue.push_back(u);
                    }
                }
            }
            for &eo in &out_edges[v] {
                if edge_alive[eo] {
                    edge_alive[eo] = false;
                    let w = to_vec[eo] as usize;
                    if token_alive[w] && !in_queue[w] {
                        in_queue[w] = true;
                        queue.push_back(w);
                    }
                }
            }
        }
    }

    edge_alive
}
