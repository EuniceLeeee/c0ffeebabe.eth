#[cfg(feature = "napi")]
use std::collections::{HashMap, HashSet, VecDeque};
use std::mem::size_of;
#[cfg(feature = "napi")]
use std::ops::Range;
#[cfg(feature = "napi")]
use std::path::PathBuf;
#[cfg(feature = "napi")]
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::atomic::{AtomicUsize, Ordering};
#[cfg(feature = "napi")]
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender, TrySendError};
use std::sync::Arc;
#[cfg(feature = "napi")]
use std::sync::RwLock;
#[cfg(feature = "napi")]
use std::thread::{self, JoinHandle};
#[cfg(feature = "napi")]
use std::time::Duration;
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(feature = "napi")]
use napi::{
    bindgen_prelude::{AsyncTask, BigInt, Buffer, Float64Array, Uint32Array, Uint8Array},
    threadsafe_function::{
        ErrorStrategy, ThreadSafeCallContext, ThreadsafeFunction, ThreadsafeFunctionCallMode,
    },
    Env, Error, JsFunction, Result, Status, Task,
};
#[cfg(feature = "napi")]
use napi_derive::napi;
use num_bigint::BigUint;
#[cfg(feature = "napi")]
use num_integer::Integer;

#[cfg(feature = "napi")]
#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

pub mod closure;
pub mod deadline_grid_abi;
pub mod econ_rules;
pub mod exec_facts;
pub mod fast_sign;
pub mod flight_recorder;
pub mod hot_pipeline;
pub mod inproc_revm;
pub mod joint_dfs;
pub mod keccak;
pub mod r2_receipt_decode;
pub mod revm_core;
pub mod state_db;
pub mod state_stream_codec;
pub mod state_stream_contracts;
pub mod state_stream_journal;
pub mod wire_codec;
pub mod ws_stream;

pub use fast_sign::{AccessListItemInput, FastSignEip1559Input, FastSignEip1559Output};
#[cfg(feature = "napi")]
pub use inproc_revm::InProcessRevmEngine;
#[cfg(feature = "napi")]
pub use revm_core::MdbxRevmEngine;

#[cfg(feature = "napi")]
const NONE: u32 = u32::MAX;
#[cfg(feature = "napi")]
const CHUNK: usize = 65_536;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
#[cfg(feature = "napi")]
const CYCLE_BATCH_SIZE: usize = 16;
const CYCLE_BATCH_BYTES: usize = 64 * 1024;
const SCRATCH_ERROR: &str = "blockscan Rust enumeration scratch memory limit exceeded";
const CANCELLED_ERROR: &str = "blockscan Rust parallel enumeration cancelled";

#[cfg(feature = "napi")]
#[napi(object)]
pub struct QuoteValue {
    pub num: BigInt,
    pub den: BigInt,
}

#[cfg(feature = "napi")]
#[napi(object)]
pub struct DfsQuote {
    pub id: String,
    pub instance: String,
    pub token_in: String,
    pub token_out: String,
    pub num: BigInt,
    pub den: BigInt,
    pub value: Option<QuoteValue>,
}

#[cfg(feature = "napi")]
#[napi(object)]
pub struct DirectedPriceSignal {
    pub token: String,
    pub buy: String,
    pub sell: String,
    pub num: BigInt,
    pub den: BigInt,
}

#[cfg(feature = "napi")]
#[napi(object)]
pub struct EnumerationInput {
    pub quotes: Vec<DfsQuote>,
    pub signals: Vec<DirectedPriceSignal>,
    pub funding: Vec<String>,
    pub min_spread_bps: f64,
    pub max_hops: f64,
    pub allow_repeated_pools: bool,
    pub prefix_pruning_enabled: bool,
    pub max_prefix_drawdown_bps: f64,
    pub deadline_at_ms: f64,
    pub traversal: String,
    pub threads: u32,
    pub memory_limit_bytes: f64,
    pub allow_repeated_tokens: Option<bool>,
    pub hop_tokens_per_step: Option<f64>,
}

#[cfg(feature = "napi")]
#[napi(object)]
pub struct CompactJointInput {
    pub from: Uint32Array,
    pub to: Uint32Array,
    pub pool: Uint32Array,
    pub has_value: Uint8Array,
    pub val_float: Float64Array,
    pub quote_float: Float64Array,
    pub bigint_words: Uint32Array,
    pub bigint_offsets: Uint32Array,
    pub token_names: Vec<String>,
    pub pools_len: u32,
    pub signal_buys: Uint32Array,
    pub signal_sells: Uint32Array,
    pub funding_tokens: Uint32Array,
    pub funding_empty: bool,
    pub min_spread_bps: f64,
    pub max_hops: f64,
    pub allow_repeated_pools: bool,
    pub allow_repeated_tokens: bool,
    pub allow_protocol_repeats: Option<bool>,
    pub prefix_pruning_enabled: bool,
    pub max_prefix_drawdown_bps: f64,
    pub hop_tokens_per_step: f64,
    pub deadline_at_ms: f64,
    pub threads: u32,
    pub memory_limit_bytes: f64,
    pub extra_resource_offsets: Option<Uint32Array>,
    pub extra_resource_pools: Option<Uint32Array>,
    pub is_protocol: Option<Uint8Array>,
}

#[cfg(feature = "napi")]
#[napi(object)]
pub struct CompactJointDeltaInput {
    pub indices: Uint32Array,
    pub from: Uint32Array,
    pub to: Uint32Array,
    pub pool: Uint32Array,
    pub has_value: Uint8Array,
    pub val_float: Float64Array,
    pub quote_float: Float64Array,
    pub bigint_words: Uint32Array,
    pub bigint_offsets: Uint32Array,
    pub new_token_names: Vec<String>,
    pub pools_len: u32,
    pub signal_buys: Uint32Array,
    pub signal_sells: Uint32Array,
    pub funding_tokens: Uint32Array,
    pub funding_empty: bool,
    pub min_spread_bps: f64,
    pub max_hops: f64,
    pub allow_repeated_pools: bool,
    pub allow_repeated_tokens: bool,
    pub allow_protocol_repeats: Option<bool>,
    pub prefix_pruning_enabled: bool,
    pub max_prefix_drawdown_bps: f64,
    pub hop_tokens_per_step: f64,
    pub deadline_at_ms: f64,
    pub threads: u32,
    pub memory_limit_bytes: f64,
    pub removed_indices: Option<Uint32Array>,
    pub value_only: Option<Uint8Array>,
    pub slot_orders: Option<Float64Array>,
    pub slots_len: Option<u32>,
    pub extra_resource_offsets: Option<Uint32Array>,
    pub extra_resource_pools: Option<Uint32Array>,
    pub is_protocol: Option<Uint8Array>,
}

#[cfg(feature = "napi")]
#[napi(object)]
pub struct CompactJointOverlayInput {
    pub indices: Uint32Array,
    pub has_value: Uint8Array,
    pub val_float: Float64Array,
    pub quote_float: Float64Array,
    pub bigint_words: Uint32Array,
    pub bigint_offsets: Uint32Array,
    pub signal_buys: Uint32Array,
    pub signal_sells: Uint32Array,
    pub funding_tokens: Uint32Array,
    pub funding_empty: bool,
    pub min_spread_bps: f64,
    pub max_hops: f64,
    pub allow_repeated_pools: bool,
    pub allow_repeated_tokens: bool,
    pub allow_protocol_repeats: Option<bool>,
    pub prefix_pruning_enabled: bool,
    pub max_prefix_drawdown_bps: f64,
    pub hop_tokens_per_step: f64,
    pub deadline_at_ms: f64,
    pub threads: u32,
    pub memory_limit_bytes: f64,
    pub max_results: Option<u32>,
    pub require_overlay_edge: Option<bool>,
    pub overlay_role_mask: Option<Uint8Array>,
    pub required_role_mask: Option<u32>,
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "napi", napi(object))]
pub struct EnumerationStats {
    pub expanded: f64,
    pub completed_signal_tokens: f64,
    pub deadline_hit: bool,
    pub closed: f64,
    pub half_paths: f64,
    pub joins: f64,
    pub signal_matched: f64,
    pub indexed_join_comparisons: f64,
    pub join_skipped_before_conflicts: f64,
    pub gate_rule: String,
    pub prefix_pruning_enabled: bool,
    pub max_prefix_drawdown_bps: f64,
    pub prefix_pruned_forward: f64,
    pub prefix_pruned_join: f64,
    pub prefix_pruned_total: f64,
    pub traversal: String,
    pub phase: String,
    pub completed_signal_pairs: Option<f64>,
    pub allow_repeated_tokens: Option<bool>,
    pub prefix_pruned_joint: Option<f64>,
    pub joint_states: Option<f64>,
    pub duplicate_states_skipped: Option<f64>,
    pub final_hop_unclosed_pruned: Option<f64>,
    pub hop_tokens_per_step: Option<f64>,
    pub hop_token_forward_quotes: Option<f64>,
    pub hop_token_reverse_quotes: Option<f64>,
    pub hop_signal_pairs_selected: Option<f64>,
}

impl EnumerationStats {
    #[cfg(feature = "napi")]
    fn new(input: &EnumerationInput) -> Self {
        Self {
            expanded: 0.0,
            completed_signal_tokens: 0.0,
            deadline_hit: false,
            closed: 0.0,
            half_paths: 0.0,
            joins: 0.0,
            signal_matched: 0.0,
            indexed_join_comparisons: 0.0,
            join_skipped_before_conflicts: 0.0,
            gate_rule: "signal-rooted-sorted-profitable-join".into(),
            prefix_pruning_enabled: input.prefix_pruning_enabled,
            max_prefix_drawdown_bps: input.max_prefix_drawdown_bps,
            prefix_pruned_forward: 0.0,
            prefix_pruned_join: 0.0,
            prefix_pruned_total: 0.0,
            traversal: input.traversal.clone(),
            phase: "prepare".into(),
            completed_signal_pairs: None,
            allow_repeated_tokens: None,
            prefix_pruned_joint: None,
            joint_states: None,
            duplicate_states_skipped: None,
            final_hop_unclosed_pruned: None,
            hop_tokens_per_step: None,
            hop_token_forward_quotes: None,
            hop_token_reverse_quotes: None,
            hop_signal_pairs_selected: None,
        }
    }

    fn new_joint_fields(
        prefix_pruning_enabled: bool,
        max_prefix_drawdown_bps: f64,
        allow_repeated_tokens: bool,
        hop_tokens_per_step: f64,
    ) -> Self {
        Self {
            expanded: 0.0,
            completed_signal_tokens: 0.0,
            deadline_hit: false,
            closed: 0.0,
            half_paths: 0.0,
            joins: 0.0,
            signal_matched: 0.0,
            indexed_join_comparisons: 0.0,
            join_skipped_before_conflicts: 0.0,
            gate_rule: "signal-rooted-joint-prefix".into(),
            prefix_pruning_enabled,
            max_prefix_drawdown_bps,
            prefix_pruned_forward: 0.0,
            prefix_pruned_join: 0.0,
            prefix_pruned_total: 0.0,
            traversal: "joint-dfs".into(),
            phase: "prepare".into(),
            completed_signal_pairs: Some(0.0),
            allow_repeated_tokens: Some(allow_repeated_tokens),
            prefix_pruned_joint: Some(0.0),
            joint_states: Some(0.0),
            duplicate_states_skipped: Some(0.0),
            final_hop_unclosed_pruned: Some(0.0),
            hop_tokens_per_step: Some(hop_tokens_per_step),
            hop_token_forward_quotes: Some(0.0),
            hop_token_reverse_quotes: Some(0.0),
            hop_signal_pairs_selected: Some(0.0),
        }
    }

    #[cfg(feature = "napi")]
    fn new_joint(input: &EnumerationInput, allow_repeated_tokens: bool, hop_tokens_per_step: f64) -> Self {
        Self::new_joint_fields(
            input.prefix_pruning_enabled,
            input.max_prefix_drawdown_bps,
            allow_repeated_tokens,
            hop_tokens_per_step,
        )
    }

    #[cfg(feature = "napi")]
    fn add_work(&mut self, other: &Self) {
        self.expanded += other.expanded;
        self.half_paths += other.half_paths;
        self.joins += other.joins;
        self.signal_matched += other.signal_matched;
        self.indexed_join_comparisons += other.indexed_join_comparisons;
        self.join_skipped_before_conflicts += other.join_skipped_before_conflicts;
        self.prefix_pruned_forward += other.prefix_pruned_forward;
        self.prefix_pruned_join += other.prefix_pruned_join;
        self.prefix_pruned_total += other.prefix_pruned_total;
    }
}

/// One non-blocking quota per invocation. Shared indexes and JavaScript/N-API
/// storage remain outside this scratch budget and need the caller's RSS guard.
struct ScratchBudget {
    used: AtomicUsize,
    limit: usize,
}

struct ScratchLease {
    budget: Arc<ScratchBudget>,
    bytes: usize,
}

impl ScratchBudget {
    fn reserve(self: &Arc<Self>, bytes: usize) -> std::result::Result<ScratchLease, String> {
        let mut lease = ScratchLease {
            budget: Arc::clone(self),
            bytes: 0,
        };
        lease.grow(bytes)?;
        Ok(lease)
    }
}

impl ScratchLease {
    fn grow(&mut self, bytes: usize) -> std::result::Result<(), String> {
        self.budget
            .used
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |used| {
                used.checked_add(bytes)
                    .filter(|next| *next <= self.budget.limit)
            })
            .map_err(|_| SCRATCH_ERROR.to_string())?;
        self.bytes += bytes;
        Ok(())
    }
}

impl Drop for ScratchLease {
    fn drop(&mut self) {
        self.budget.used.fetch_sub(self.bytes, Ordering::AcqRel);
    }
}

fn integer_bytes(bits: u64) -> usize {
    // Include spare limb capacity; num-bigint multiplication owns temporaries.
    (bits as usize)
        .div_ceil(64)
        .saturating_add(1)
        .saturating_mul(16)
}

fn route_key_bytes(length: usize) -> usize {
    // Hash table growth, key Vec capacity and allocator metadata.
    2 * (size_of::<Vec<usize>>() + length * size_of::<usize>()) + 128
}

#[cfg(feature = "napi")]
#[derive(Clone)]
struct Rate {
    n: BigUint,
    d: BigUint,
}

#[cfg(feature = "napi")]
impl Rate {
    fn one() -> Self {
        Self {
            n: 1u32.into(),
            d: 1u32.into(),
        }
    }

    fn reduced(self) -> Self {
        let common = self.n.gcd(&self.d);
        Self {
            n: self.n / &common,
            d: self.d / common,
        }
    }
}

#[cfg(feature = "napi")]
struct IndexedQuote {
    from: usize,
    to: usize,
    pool: usize,
    token_in: String,
    token_out: String,
    rate: Rate,
    value: Option<Rate>,
}

#[cfg(feature = "napi")]
struct Anchor {
    token: usize,
    buys: HashSet<usize>,
    sells: HashSet<usize>,
}

/// The same chunked, prepend-linked storage as the TypeScript reference.
#[cfg(feature = "napi")]
struct HalfLayer {
    head: Vec<u32>,
    chunks: Vec<Vec<u32>>,
    count: usize,
    hops: usize,
    memory: ScratchLease,
}

#[cfg(feature = "napi")]
impl HalfLayer {
    fn new(tokens: usize, hops: usize, memory: &Arc<ScratchBudget>) -> Result<Self> {
        let lease = memory
            .reserve(tokens * size_of::<u32>() + size_of::<Self>() + 128)
            .map_err(Error::from_reason)?;
        Ok(Self {
            head: vec![NONE; tokens],
            chunks: Vec::new(),
            count: 0,
            hops,
            memory: lease,
        })
    }

    fn add(&mut self, token: usize, path: &[usize]) -> Result<()> {
        let index = self.count;
        self.count += 1;
        if index >= NONE as usize {
            return Err(Error::from_reason("paired path index capacity exceeded"));
        }
        let stride = self.hops + 1;
        let chunk = index / CHUNK;
        let offset = (index % CHUNK) * stride;
        if chunk == self.chunks.len() {
            self.memory
                .grow(CHUNK * stride * size_of::<u32>() + 2 * size_of::<Vec<u32>>() + 128)
                .map_err(Error::from_reason)?;
            self.chunks.push(vec![0; CHUNK * stride]);
        }
        let values = &mut self.chunks[chunk];
        for i in 0..self.hops {
            values[offset + i] = path[i] as u32;
        }
        values[offset + self.hops] = self.head[token];
        self.head[token] = index as u32;
        Ok(())
    }

    fn read(&self, index: u32, path: &mut Vec<usize>) -> u32 {
        let index = index as usize;
        let values = &self.chunks[index / CHUNK];
        let offset = (index % CHUNK) * (self.hops + 1);
        path.resize(self.hops, 0);
        for i in 0..self.hops {
            path[i] = values[offset + i] as usize;
        }
        values[offset + self.hops]
    }
}

#[cfg(feature = "napi")]
struct SortedHalf {
    index: u32,
    rate: Rate,
    min_prefix: Option<Rate>,
}

#[cfg(feature = "napi")]
#[derive(Clone)]
struct Enumerator {
    edges: Arc<Vec<IndexedQuote>>,
    outgoing: Arc<Vec<Vec<usize>>>,
    incoming: Arc<Vec<Vec<usize>>>,
    partners: Arc<Vec<HashSet<usize>>>,
    anchors: Arc<Vec<Anchor>>,
    funding: Arc<HashSet<String>>,
    max_half: usize,
    max_hops: usize,
    threshold: BigUint,
    prefix_floor: u32,
    allow_repeated_pools: bool,
    prefix_pruning_enabled: bool,
    deadline_at_ms: f64,
    stats: EnumerationStats,
    memory: Arc<ScratchBudget>,
    cancelled: Option<Arc<AtomicBool>>,
}

#[cfg(feature = "napi")]
fn positive(value: &BigInt, message: &'static str) -> std::result::Result<BigUint, String> {
    if value.sign_bit || value.words.iter().all(|word| *word == 0) {
        return Err(message.to_string());
    }
    Ok(BigUint::new(
        value
            .words
            .iter()
            .flat_map(|word| [*word as u32, (word >> 32) as u32])
            .collect(),
    ))
}

#[cfg(feature = "napi")]
fn intern(map: &mut HashMap<String, usize>, key: &str) -> usize {
    if let Some(id) = map.get(key) {
        return *id;
    }
    let id = map.len();
    map.insert(key.to_owned(), id);
    id
}

#[cfg(feature = "napi")]
fn expired(stats: &mut EnumerationStats, deadline_at_ms: f64) -> bool {
    if !stats.deadline_hit {
        stats.deadline_hit = deadline_expired(deadline_at_ms);
    }
    stats.deadline_hit
}

pub(crate) fn now_unix_ms() -> f64 {
    match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(duration) => duration.as_millis() as f64,
        Err(error) => -(error.duration().as_millis() as f64),
    }
}

fn deadline_expired(deadline_at_ms: f64) -> bool {
    now_unix_ms() >= deadline_at_ms
}

fn above_spread(n: &BigUint, d: &BigUint, threshold: &BigUint) -> bool {
    n * 10_000u32 > d * threshold
}

#[cfg(feature = "napi")]
impl Enumerator {
    fn expired(&mut self) -> bool {
        if self
            .cancelled
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::Acquire))
        {
            self.stats.deadline_hit = true;
            return true;
        }
        expired(&mut self.stats, self.deadline_at_ms)
    }

    fn sorted_half_bytes(&self, path: &[usize]) -> usize {
        let mut raw_n = 0u64;
        let mut raw_d = 0u64;
        let mut value_n = 0u64;
        let mut value_d = 0u64;
        for id in path {
            let quote = &self.edges[*id];
            raw_n = raw_n.saturating_add(quote.rate.n.bits());
            raw_d = raw_d.saturating_add(quote.rate.d.bits());
            if self.prefix_pruning_enabled {
                let value = quote.value.as_ref().unwrap();
                value_n = value_n.saturating_add(value.n.bits());
                value_d = value_d.saturating_add(value.d.bits());
            }
        }
        // Product bit lengths cannot exceed the sums above. Charge spare Vec
        // capacity and several products for value-prefix and sort temporaries.
        2 * size_of::<SortedHalf>()
            + 128
            + 4 * (integer_bytes(raw_n)
                + integer_bytes(raw_d)
                + integer_bytes(value_n)
                + integer_bytes(value_d))
    }

    fn rate(&self, path: &[usize], value: bool) -> Rate {
        let mut result = Rate::one();
        for id in path {
            let quote = &self.edges[*id];
            let rate = if value {
                quote.value.as_ref().unwrap()
            } else {
                &quote.rate
            };
            result.n *= &rate.n;
            result.d *= &rate.d;
        }
        result
    }

    fn minimum_value_prefix(&self, path: &[usize]) -> Rate {
        let mut rate = Rate::one();
        let mut minimum = Rate::one();
        for id in path {
            let value = self.edges[*id].value.as_ref().unwrap();
            rate.n *= &value.n;
            rate.d *= &value.d;
            if &rate.n * &minimum.d < &minimum.n * &rate.d {
                minimum = rate.clone();
            }
        }
        minimum
    }

    #[allow(clippy::too_many_arguments)]
    fn extend(
        &mut self,
        anchor: usize,
        reverse: bool,
        seeds: &HashSet<usize>,
        layers: &mut [HalfLayer],
        path: &mut Vec<usize>,
        execution_path: &mut Vec<usize>,
        token: usize,
        recurse: bool,
        prefix: &Rate,
    ) -> Result<()> {
        let count = if reverse {
            self.incoming[token].len()
        } else {
            self.outgoing[token].len()
        };
        for i in 0..count {
            let expanded = self.stats.expanded;
            self.stats.expanded += 1.0;
            if expanded as u64 & 4095 == 0 && self.expired() {
                return Ok(());
            }
            let id = if reverse {
                self.incoming[token][i]
            } else {
                self.outgoing[token][i]
            };
            let edge = &self.edges[id];
            let next = if reverse { edge.from } else { edge.to };
            if path.is_empty() && !seeds.contains(&id) {
                continue;
            }
            if path.iter().any(|old_id| {
                let old = &self.edges[*old_id];
                !self.allow_repeated_pools && old.pool == edge.pool
            }) {
                continue;
            }
            let next_prefix = if self.prefix_pruning_enabled && !reverse {
                let value = edge.value.as_ref().unwrap();
                let next = Rate {
                    n: &prefix.n * &value.n,
                    d: &prefix.d * &value.d,
                };
                if &next.n * 10_000u32 < &next.d * self.prefix_floor {
                    self.stats.prefix_pruned_forward += 1.0;
                    self.stats.prefix_pruned_total += 1.0;
                    continue;
                }
                Some(next)
            } else {
                None
            };
            path.push(id);
            execution_path.resize(path.len(), 0);
            for j in 0..path.len() {
                execution_path[j] = path[if reverse { path.len() - 1 - j } else { j }];
            }
            layers[path.len() - 1].add(next, execution_path)?;
            self.stats.half_paths += 1.0;
            if recurse && path.len() < self.max_half {
                self.extend(
                    anchor,
                    reverse,
                    seeds,
                    layers,
                    path,
                    execution_path,
                    next,
                    true,
                    next_prefix.as_ref().unwrap_or(prefix),
                )?;
            }
            path.pop();
            if self.stats.deadline_hit {
                return Ok(());
            }
        }
        Ok(())
    }

    fn halves(
        &mut self,
        anchor: usize,
        reverse: bool,
        seeds: &HashSet<usize>,
    ) -> Result<Vec<HalfLayer>> {
        let mut result = (1..=self.max_half)
            .map(|hops| HalfLayer::new(self.outgoing.len(), hops, &self.memory))
            .collect::<Result<Vec<_>>>()?;
        let mut path = Vec::new();
        let mut execution_path = Vec::new();
        self.stats.phase = if reverse { "reverse" } else { "forward" }.into();
        if self.stats.traversal == "dfs" {
            self.extend(
                anchor,
                reverse,
                seeds,
                &mut result,
                &mut path,
                &mut execution_path,
                anchor,
                true,
                &Rate::one(),
            )?;
        } else {
            for hops in 1..=self.max_half {
                if self.stats.deadline_hit {
                    break;
                }
                if hops == 1 {
                    self.extend(
                        anchor,
                        reverse,
                        seeds,
                        &mut result,
                        &mut path,
                        &mut execution_path,
                        anchor,
                        false,
                        &Rate::one(),
                    )?;
                } else {
                    let count = result[hops - 2].count;
                    for pi in 0..count {
                        if pi & 4095 == 0 && self.expired() {
                            break;
                        }
                        result[hops - 2].read(pi as u32, &mut path);
                        if reverse {
                            path.reverse();
                        }
                        let last = &self.edges[*path.last().unwrap()];
                        let endpoint = if reverse { last.from } else { last.to };
                        let prefix = if self.prefix_pruning_enabled && !reverse {
                            self.rate(&path, true)
                        } else {
                            Rate::one()
                        };
                        self.extend(
                            anchor,
                            reverse,
                            seeds,
                            &mut result,
                            &mut path,
                            &mut execution_path,
                            endpoint,
                            false,
                            &prefix,
                        )?;
                        if self.stats.deadline_hit {
                            break;
                        }
                    }
                }
            }
        }
        Ok(result)
    }

    fn run<F>(&mut self, anchor_range: Range<usize>, emit: &mut F) -> Result<()>
    where
        F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
    {
        if self.funding.is_empty() {
            return Ok(());
        }
        let mut emitted_memory = self.memory.reserve(0).map_err(Error::from_reason)?;
        let mut emitted = HashSet::<Vec<usize>>::new();
        for anchor_index in anchor_range {
            if self.expired() {
                break;
            }
            let anchor = self.anchors[anchor_index].token;
            let sells = self.anchors[anchor_index].sells.clone();
            let forward = self.halves(anchor, false, &sells)?;
            let reverse = if self.stats.deadline_hit {
                Vec::new()
            } else {
                let buys = self.anchors[anchor_index].buys.clone();
                self.halves(anchor, true, &buys)?
            };
            if self.stats.deadline_hit {
                break;
            }
            self.stats.phase = "join".into();
            let mut p = Vec::new();
            let mut q = Vec::new();
            'outer: for b in &reverse {
                for token in 0..self.outgoing.len() {
                    if token & 4095 == 0 && self.expired() {
                        break 'outer;
                    }
                    if b.head[token] == NONE {
                        continue;
                    }
                    let mut sorted_memory = self.memory.reserve(0).map_err(Error::from_reason)?;
                    let mut sorted = Vec::new();
                    let mut qi = b.head[token];
                    while qi != NONE {
                        if sorted.len() & 4095 == 0 && self.expired() {
                            break 'outer;
                        }
                        let index = qi;
                        qi = b.read(qi, &mut q);
                        sorted_memory
                            .grow(self.sorted_half_bytes(&q))
                            .map_err(Error::from_reason)?;
                        sorted.push(SortedHalf {
                            index,
                            rate: self.rate(&q, false),
                            min_prefix: if self.prefix_pruning_enabled {
                                Some(self.minimum_value_prefix(&q))
                            } else {
                                None
                            },
                        });
                    }
                    sorted.sort_by(|x, y| {
                        (&x.rate.n * &y.rate.d)
                            .cmp(&(&y.rate.n * &x.rate.d))
                            .then(x.index.cmp(&y.index))
                    });
                    if self.expired() {
                        break 'outer;
                    }
                    for a in &forward {
                        if a.hops + b.hops > self.max_hops {
                            continue;
                        }
                        if a.hops != (a.hops + b.hops).saturating_sub(self.max_half).max(1) {
                            continue;
                        }
                        let mut pi = a.head[token];
                        while pi != NONE {
                            if self.expired() {
                                break 'outer;
                            }
                            pi = a.read(pi, &mut p);
                            let ar = self.rate(&p, false);
                            let forward_value = if self.prefix_pruning_enabled {
                                Some(self.rate(&p, true))
                            } else {
                                None
                            };
                            let (mut low, mut high) = (0, sorted.len());
                            while low < high {
                                let mid = (low + high) / 2;
                                let br = &sorted[mid];
                                self.stats.indexed_join_comparisons += 1.0;
                                if above_spread(
                                    &(&ar.n * &br.rate.n),
                                    &(&ar.d * &br.rate.d),
                                    &self.threshold,
                                ) {
                                    high = mid;
                                } else {
                                    low = mid + 1;
                                }
                            }
                            self.stats.join_skipped_before_conflicts += low as f64;
                            for br in &sorted[low..] {
                                b.read(br.index, &mut q);
                                let joins = self.stats.joins;
                                self.stats.joins += 1.0;
                                if joins as u64 & 4095 == 0 && self.expired() {
                                    break 'outer;
                                }
                                if !self.partners[p[0]].contains(q.last().unwrap()) {
                                    continue;
                                }
                                self.stats.signal_matched += 1.0;
                                if let Some(value) = &forward_value {
                                    let minimum = br.min_prefix.as_ref().unwrap();
                                    if &value.n * &minimum.n * 10_000u32
                                        < &value.d * &minimum.d * self.prefix_floor
                                    {
                                        self.stats.prefix_pruned_join += 1.0;
                                        self.stats.prefix_pruned_total += 1.0;
                                        continue;
                                    }
                                }
                                let conflict = p.iter().any(|p_id| {
                                    let left = &self.edges[*p_id];
                                    q.iter().any(|q_id| {
                                        let right = &self.edges[*q_id];
                                        !self.allow_repeated_pools && left.pool == right.pool
                                    })
                                });
                                if conflict {
                                    continue;
                                }
                                let path = p.iter().chain(q.iter()).copied().collect::<Vec<_>>();
                                let n = &ar.n * &br.rate.n;
                                let d = &ar.d * &br.rate.d;
                                for start in 0..path.len() {
                                    if !self.funding.contains(&self.edges[path[start]].token_in) {
                                        continue;
                                    }
                                    let rotated = (0..path.len())
                                        .map(|offset| path[(start + offset) % path.len()])
                                        .collect::<Vec<_>>();
                                    if emitted.contains(&rotated) {
                                        continue;
                                    }
                                    emitted_memory
                                        .grow(route_key_bytes(rotated.len()))
                                        .map_err(Error::from_reason)?;
                                    emitted.insert(rotated.clone());
                                    self.stats.closed += 1.0;
                                    emit(&rotated, &n, &d)?;
                                }
                            }
                        }
                    }
                }
            }
            if self.stats.deadline_hit {
                break;
            }
            self.stats.completed_signal_tokens += 1.0;
        }
        self.expired();
        self.stats.phase = if self.stats.deadline_hit {
            "interrupted"
        } else {
            "complete"
        }
        .into();
        Ok(())
    }
}

struct Cycle {
    path: Vec<usize>,
    n: BigUint,
    d: BigUint,
    _memory: ScratchLease,
}

enum WorkerStatus {
    Complete,
    Cancelled,
    Failed(String),
}

#[cfg(feature = "napi")]
struct WorkerOutcome {
    stats: EnumerationStats,
    status: WorkerStatus,
}

#[cfg(feature = "napi")]
struct Worker {
    receiver: Option<Receiver<Vec<Cycle>>>,
    handle: Option<JoinHandle<WorkerOutcome>>,
    cancelled: Arc<AtomicBool>,
}

#[cfg(feature = "napi")]
impl Worker {
    fn finish(&mut self) -> std::result::Result<WorkerOutcome, String> {
        self.receiver.take();
        self.handle
            .take()
            .unwrap()
            .join()
            .map_err(|_| "blockscan Rust enumeration worker panicked".to_owned())
    }
}

#[cfg(feature = "napi")]
impl Drop for Worker {
    fn drop(&mut self) {
        // Also cover unwinding: no worker may outlive its synchronous caller.
        if let Some(handle) = self.handle.take() {
            self.cancelled.store(true, Ordering::Release);
            self.receiver.take();
            let _ = handle.join();
        }
    }
}

#[cfg(feature = "napi")]
fn send_batch(
    sender: &SyncSender<Vec<Cycle>>,
    mut batch: Vec<Cycle>,
    deadline: f64,
    cancelled: &AtomicBool,
) -> bool {
    loop {
        if cancelled.load(Ordering::Acquire) || deadline_expired(deadline) {
            return false;
        }
        match sender.try_send(batch) {
            Ok(()) => return true,
            Err(TrySendError::Disconnected(_)) => return false,
            Err(TrySendError::Full(returned)) => batch = returned,
        }
        // Never wait indefinitely on a later anchor's full queue.
        thread::sleep(Duration::from_millis(1));
    }
}

#[cfg(feature = "napi")]
fn spawn_worker(
    template: &Enumerator,
    anchor: usize,
    cancelled: &Arc<AtomicBool>,
) -> Result<Worker> {
    let mut engine = template.clone();
    engine.cancelled = Some(Arc::clone(cancelled));
    let cancelled_worker = Arc::clone(cancelled);
    let memory = Arc::clone(&engine.memory);
    let deadline = engine.deadline_at_ms;
    let (sender, receiver) = mpsc::sync_channel(1);
    let handle = thread::Builder::new()
        .name(format!("blockscan-anchor-{anchor}"))
        .spawn(move || {
            let mut batch = Vec::new();
            let mut batch_bytes = 0usize;
            let mut send_cancelled = false;
            let result = engine.run(anchor..anchor + 1, &mut |path, n, d| {
                if cancelled_worker.load(Ordering::Acquire) || deadline_expired(deadline) {
                    send_cancelled = true;
                    return Err(Error::from_reason(CANCELLED_ERROR));
                }
                let bytes = 2 * size_of::<Cycle>()
                    + route_key_bytes(path.len())
                    + integer_bytes(n.bits())
                    + integer_bytes(d.bits())
                    + 128;
                if !batch.is_empty() && batch_bytes.saturating_add(bytes) > CYCLE_BATCH_BYTES {
                    if !send_batch(
                        &sender,
                        std::mem::take(&mut batch),
                        deadline,
                        &cancelled_worker,
                    ) {
                        send_cancelled = true;
                        return Err(Error::from_reason(CANCELLED_ERROR));
                    }
                    batch_bytes = 0;
                }
                let lease = memory.reserve(bytes).map_err(Error::from_reason)?;
                batch.push(Cycle {
                    path: path.to_vec(),
                    n: n.clone(),
                    d: d.clone(),
                    _memory: lease,
                });
                batch_bytes += bytes;
                if batch.len() == CYCLE_BATCH_SIZE || batch_bytes >= CYCLE_BATCH_BYTES {
                    if !send_batch(
                        &sender,
                        std::mem::take(&mut batch),
                        deadline,
                        &cancelled_worker,
                    ) {
                        send_cancelled = true;
                        return Err(Error::from_reason(CANCELLED_ERROR));
                    }
                    batch_bytes = 0;
                }
                Ok(())
            });
            let status = match result {
                Err(error) if !send_cancelled => {
                    cancelled_worker.store(true, Ordering::Release);
                    WorkerStatus::Failed(error.reason)
                }
                _ if send_cancelled
                    || engine.stats.deadline_hit
                    || cancelled_worker.load(Ordering::Acquire) =>
                {
                    WorkerStatus::Cancelled
                }
                _ => {
                    if batch.is_empty() || send_batch(&sender, batch, deadline, &cancelled_worker) {
                        WorkerStatus::Complete
                    } else {
                        WorkerStatus::Cancelled
                    }
                }
            };
            WorkerOutcome {
                stats: engine.stats,
                status,
            }
        })
        .map_err(|error| {
            Error::from_reason(format!(
                "blockscan Rust enumeration worker spawn failed: {error}"
            ))
        })?;
    Ok(Worker {
        receiver: Some(receiver),
        handle: Some(handle),
        cancelled: Arc::clone(cancelled),
    })
}

#[cfg(feature = "napi")]
impl Enumerator {
    fn run_parallel<F>(&mut self, threads: usize, emit: &mut F) -> Result<()>
    where
        F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
    {
        if self.funding.is_empty() {
            return Ok(());
        }
        let template = self.clone();
        let cancelled = Arc::new(AtomicBool::new(false));
        let mut workers = VecDeque::<Worker>::new();
        let mut next_anchor = 0usize;
        let mut error = None;
        let mut timed_out = false;
        let mut emitted_memory = self.memory.reserve(0).map_err(Error::from_reason)?;
        let mut emitted = HashSet::<Vec<usize>>::new();
        while next_anchor < self.anchors.len() && workers.len() < threads {
            match spawn_worker(&template, next_anchor, &cancelled) {
                Ok(worker) => {
                    workers.push_back(worker);
                    next_anchor += 1;
                }
                Err(failure) => {
                    error = Some(failure);
                    break;
                }
            }
        }
        'drain: while error.is_none() && !workers.is_empty() {
            if deadline_expired(self.deadline_at_ms) {
                timed_out = true;
                break;
            }
            if cancelled.load(Ordering::Acquire) {
                break;
            }
            let received = workers
                .front()
                .unwrap()
                .receiver
                .as_ref()
                .unwrap()
                .recv_timeout(Duration::from_millis(2));
            match received {
                Ok(batch) => {
                    for cycle in batch {
                        if deadline_expired(self.deadline_at_ms) {
                            timed_out = true;
                            break 'drain;
                        }
                        if cancelled.load(Ordering::Acquire) {
                            break 'drain;
                        }
                        if emitted.contains(&cycle.path) {
                            continue;
                        }
                        if let Err(failure) = emitted_memory.grow(route_key_bytes(cycle.path.len()))
                        {
                            error = Some(Error::from_reason(failure));
                            break 'drain;
                        }
                        emitted.insert(cycle.path.clone());
                        self.stats.closed += 1.0;
                        if let Err(failure) = emit(&cycle.path, &cycle.n, &cycle.d) {
                            // Preserve the original N-API exception across cleanup.
                            error = Some(failure);
                            break 'drain;
                        }
                    }
                }
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => {
                    let mut worker = workers.pop_front().unwrap();
                    match worker.finish() {
                        Ok(outcome) => {
                            self.stats.add_work(&outcome.stats);
                            match outcome.status {
                                WorkerStatus::Complete => self.stats.completed_signal_tokens += 1.0,
                                WorkerStatus::Cancelled => {
                                    timed_out |= deadline_expired(self.deadline_at_ms);
                                    break;
                                }
                                WorkerStatus::Failed(reason) => {
                                    error = Some(Error::from_reason(reason));
                                    break;
                                }
                            }
                        }
                        Err(reason) => {
                            error = Some(Error::from_reason(reason));
                            break;
                        }
                    }
                    if next_anchor < self.anchors.len() {
                        match spawn_worker(&template, next_anchor, &cancelled) {
                            Ok(worker) => {
                                workers.push_back(worker);
                                next_anchor += 1;
                            }
                            Err(failure) => {
                                error = Some(failure);
                                break;
                            }
                        }
                    }
                }
            }
        }
        cancelled.store(true, Ordering::Release);
        // Disconnect every queue before joining any producer, including later
        // anchors blocked behind the ordered consumer.
        for worker in &mut workers {
            worker.receiver.take();
        }
        for mut worker in workers {
            match worker.finish() {
                Ok(outcome) => {
                    self.stats.add_work(&outcome.stats);
                    if let WorkerStatus::Failed(reason) = outcome.status {
                        if error.is_none() {
                            error = Some(Error::from_reason(reason));
                        }
                    }
                }
                Err(reason) => {
                    if error.is_none() {
                        error = Some(Error::from_reason(reason));
                    }
                }
            }
        }
        if let Some(error) = error {
            return Err(error);
        }
        timed_out |= deadline_expired(self.deadline_at_ms);
        if !timed_out && self.stats.completed_signal_tokens != self.anchors.len() as f64 {
            return Err(Error::from_reason(CANCELLED_ERROR));
        }
        self.stats.deadline_hit = timed_out;
        self.stats.phase = if timed_out { "interrupted" } else { "complete" }.into();
        Ok(())
    }
}

#[cfg(feature = "napi")]
fn enumerate_inner<F>(input: EnumerationInput, mut emit: F) -> Result<EnumerationStats>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
{
    if input.traversal == "joint-dfs" {
        return joint_dfs::enumerate_joint_inner(input, |indices, n, d| {
            emit(indices, n, d).map_err(|e| e.reason)
        })
        .map_err(Error::from_reason);
    }
    let safe_integer =
        |value: f64| value.is_finite() && value.fract() == 0.0 && value.abs() <= MAX_SAFE_INTEGER;
    if !safe_integer(input.min_spread_bps)
        || input.min_spread_bps < 0.0
        || !safe_integer(input.max_hops)
        || input.max_hops < 2.0
    {
        return Err(Error::from_reason(
            "paired enumeration requires integer spread bps and maxHops >= 2",
        ));
    }
    if !safe_integer(input.max_prefix_drawdown_bps)
        || input.max_prefix_drawdown_bps < 0.0
        || input.max_prefix_drawdown_bps > 10_000.0
    {
        return Err(Error::from_reason(
            "maxPrefixDrawdownBps must be a safe integer from 0 to 10000",
        ));
    }
    if input.traversal != "dfs" && input.traversal != "layered" {
        return Err(Error::from_reason(
            "SEARCHER_BLOCKSCAN_ENUMERATION_METHOD must be dfs or layered",
        ));
    }
    if !(1..=8).contains(&input.threads) {
        return Err(Error::from_reason(
            "Rust enumeration threads must be an integer from 1 to 8",
        ));
    }
    if !safe_integer(input.memory_limit_bytes)
        || !(1.0..=2_147_483_648.0).contains(&input.memory_limit_bytes)
    {
        return Err(Error::from_reason(
            "Rust enumeration memoryLimitBytes must be an integer from 1 to 2147483648",
        ));
    }
    let mut stats = EnumerationStats::new(&input);
    if expired(&mut stats, input.deadline_at_ms) {
        return Ok(stats);
    }
    let mut tokens = HashMap::new();
    let mut pools = HashMap::new();
    let mut by_id = HashMap::new();
    let mut edges = Vec::new();
    for quote in input.quotes {
        if by_id.contains_key(&quote.id) {
            return Err(Error::from_reason("duplicate directed quote id"));
        }
        let rate = Rate {
            n: positive(&quote.num, "invalid directed quote amount").map_err(Error::from_reason)?,
            d: positive(&quote.den, "invalid directed quote amount").map_err(Error::from_reason)?,
        };
        by_id.insert(quote.id, edges.len());
        let value = quote
            .value
            .map(|value| -> Result<Rate> {
                let rate = Rate {
                    n: positive(&value.num, "invalid quote value").map_err(Error::from_reason)?,
                    d: positive(&value.den, "invalid quote value").map_err(Error::from_reason)?,
                };
                // Reference values only feed exact prefix comparisons. Reduce
                // once at ingestion; raw quote/callback products stay untouched.
                Ok(if input.prefix_pruning_enabled {
                    rate.reduced()
                } else {
                    rate
                })
            })
            .transpose()?;
        edges.push(IndexedQuote {
            from: intern(&mut tokens, &quote.token_in),
            to: intern(&mut tokens, &quote.token_out),
            pool: intern(&mut pools, &quote.instance),
            token_in: quote.token_in,
            token_out: quote.token_out,
            rate,
            value,
        });
    }
    let mut outgoing = vec![Vec::new(); tokens.len()];
    let mut incoming = vec![Vec::new(); tokens.len()];
    for (id, edge) in edges.iter().enumerate() {
        if edge.value.is_none() {
            continue;
        }
        outgoing[edge.from].push(id);
        incoming[edge.to].push(id);
    }
    let mut partners = (0..edges.len()).map(|_| HashSet::new()).collect::<Vec<_>>();
    let mut anchors = Vec::<Anchor>::new();
    let mut anchor_index = HashMap::new();
    let mut pair_count = 0usize;
    // Match BigInt(10_000 + bps), including JavaScript's Number addition.
    let threshold = BigUint::from((10_000.0 + input.min_spread_bps) as u64);
    for signal in input.signals {
        let (Some(&b), Some(&s)) = (by_id.get(&signal.buy), by_id.get(&signal.sell)) else {
            continue;
        };
        let (buy, sell) = (&edges[b], &edges[s]);
        if buy.token_out != signal.token
            || sell.token_in != signal.token
            || (!input.allow_repeated_pools && buy.pool == sell.pool)
        {
            return Err(Error::from_reason("invalid directed price signal"));
        }
        let den = positive(&signal.den, "invalid directed price signal").map_err(Error::from_reason)?;
        let num = positive(&signal.num, "invalid directed price signal").map_err(Error::from_reason)?;
        if !above_spread(&num, &den, &threshold) {
            continue;
        }
        partners[s].insert(b);
        pair_count += 1;
        let index = *anchor_index.entry(sell.from).or_insert_with(|| {
            let index = anchors.len();
            anchors.push(Anchor {
                token: sell.from,
                buys: HashSet::new(),
                sells: HashSet::new(),
            });
            index
        });
        anchors[index].buys.insert(b);
        anchors[index].sells.insert(s);
    }
    if expired(&mut stats, input.deadline_at_ms) || pair_count == 0 {
        return Ok(stats);
    }
    let max_hops = input.max_hops as usize;
    let max_half = (max_hops + 1) / 2;
    let mut engine = Enumerator {
        edges: Arc::new(edges),
        outgoing: Arc::new(outgoing),
        incoming: Arc::new(incoming),
        partners: Arc::new(partners),
        anchors: Arc::new(anchors),
        funding: Arc::new(input.funding.into_iter().collect()),
        max_half,
        max_hops,
        threshold,
        prefix_floor: if input.prefix_pruning_enabled {
            (10_000.0 - input.max_prefix_drawdown_bps) as u32
        } else {
            0
        },
        allow_repeated_pools: input.allow_repeated_pools,
        prefix_pruning_enabled: input.prefix_pruning_enabled,
        deadline_at_ms: input.deadline_at_ms,
        stats,
        memory: Arc::new(ScratchBudget {
            used: AtomicUsize::new(0),
            limit: input.memory_limit_bytes as usize,
        }),
        cancelled: None,
    };
    if input.threads == 1 {
        engine.run(0..engine.anchors.len(), &mut emit)?;
    } else {
        engine.run_parallel(input.threads as usize, &mut emit)?;
    }
    Ok(engine.stats)
}

#[cfg(feature = "napi")]
#[napi]
pub fn enumerate(
    env: Env,
    input: EnumerationInput,
    on_cycle: JsFunction,
) -> Result<EnumerationStats> {
    enumerate_inner(input, |indices, n, d| {
        // Only completed cycles cross N-API. The callback is synchronous and
        // consumes the same deadline as search; each call has a bounded scope.
        env.run_in_scope(|| {
            let mut path = env.create_array_with_length(indices.len())?;
            for (offset, index) in indices.iter().enumerate() {
                path.set_element(offset as u32, env.create_uint32(*index as u32)?)?;
            }
            let num = env.create_bigint_from_words(false, n.to_u64_digits())?;
            let den = env.create_bigint_from_words(false, d.to_u64_digits())?;
            on_cycle.call(
                None,
                &[
                    path.into_unknown(),
                    num.into_unknown()?,
                    den.into_unknown()?,
                ],
            )?;
            Ok(())
        })
    })
}

#[cfg(feature = "napi")]
#[napi]
pub fn enumerate_joint_compact(
    env: Env,
    input: CompactJointInput,
    on_cycle: JsFunction,
) -> Result<EnumerationStats> {
    joint_dfs::enumerate_joint_compact_inner(input, |indices, n, d| {
        emit_js_cycle(&env, &on_cycle, indices, n, d).map_err(|e| e.reason)
    })
    .map_err(Error::from_reason)
}

#[cfg(feature = "napi")]
fn emit_js_cycle(
    env: &Env,
    on_cycle: &JsFunction,
    indices: &[usize],
    n: &BigUint,
    d: &BigUint,
) -> Result<()> {
    env.run_in_scope(|| {
        let mut path = env.create_array_with_length(indices.len())?;
        for (offset, index) in indices.iter().enumerate() {
            path.set_element(offset as u32, env.create_uint32(*index as u32)?)?;
        }
        let num = env.create_bigint_from_words(false, n.to_u64_digits())?;
        let den = env.create_bigint_from_words(false, d.to_u64_digits())?;
        on_cycle.call(
            None,
            &[
                path.into_unknown(),
                num.into_unknown()?,
                den.into_unknown()?,
            ],
        )?;
        Ok(())
    })
}

#[cfg(feature = "napi")]
#[napi(object)]
pub struct AsyncOverlayCycle {
    pub indices: Vec<u32>,
    pub num: BigInt,
    pub den: BigInt,
}

#[cfg(feature = "napi")]
#[napi(object)]
pub struct AsyncOverlayResult {
    pub stats: EnumerationStats,
    pub cycles: Vec<AsyncOverlayCycle>,
}

#[cfg(feature = "napi")]
pub struct OverlayEnumerateTask {
    session: Arc<RwLock<joint_dfs::JointSessionState>>,
    indices: Vec<u32>,
    has_value: Vec<u8>,
    val_float: Vec<f64>,
    quote_float: Vec<f64>,
    bigint_words: Vec<u32>,
    bigint_offsets: Vec<u32>,
    signal_buys: Vec<u32>,
    signal_sells: Vec<u32>,
    funding_tokens: Vec<u32>,
    funding_empty: bool,
    min_spread_bps: f64,
    max_hops: f64,
    allow_repeated_pools: bool,
    allow_repeated_tokens: bool,
    allow_protocol_repeats: bool,
    prefix_pruning_enabled: bool,
    max_prefix_drawdown_bps: f64,
    hop_tokens_per_step: f64,
    deadline_at_ms: f64,
    threads: u32,
    memory_limit_bytes: f64,
    max_results: Option<u32>,
    require_overlay_edge: bool,
    overlay_role_mask: Option<Vec<u8>>,
    required_role_mask: u8,
}

#[cfg(feature = "napi")]
#[napi]
impl Task for OverlayEnumerateTask {
    type Output = (EnumerationStats, Vec<(Vec<u32>, BigUint, BigUint)>);
    type JsValue = AsyncOverlayResult;

    fn compute(&mut self) -> Result<Self::Output> {
        let guard = self
            .session
            .read()
            .map_err(|_| Error::from_reason("joint graph session lock poisoned"))?;
        let mut cycles: Vec<(Vec<u32>, BigUint, BigUint)> = Vec::new();
        let stats = guard
            .enumerate_with_overlay_slices(
                joint_dfs::CompactJointOverlaySlices {
                    indices: &self.indices,
                    has_value: &self.has_value,
                    val_float: &self.val_float,
                    quote_float: &self.quote_float,
                    bigint_words: &self.bigint_words,
                    bigint_offsets: &self.bigint_offsets,
                    signal_buys: &self.signal_buys,
                    signal_sells: &self.signal_sells,
                    funding_tokens: &self.funding_tokens,
                    funding_empty: self.funding_empty,
                    min_spread_bps: self.min_spread_bps,
                    max_hops: self.max_hops,
                    allow_repeated_pools: self.allow_repeated_pools,
                    allow_repeated_tokens: self.allow_repeated_tokens,
                    allow_protocol_repeats: self.allow_protocol_repeats,
                    prefix_pruning_enabled: self.prefix_pruning_enabled,
                    max_prefix_drawdown_bps: self.max_prefix_drawdown_bps,
                    hop_tokens_per_step: self.hop_tokens_per_step,
                    deadline_at_ms: self.deadline_at_ms,
                    threads: self.threads,
                    memory_limit_bytes: self.memory_limit_bytes,
                    max_results: self.max_results,
                    require_overlay_edge: self.require_overlay_edge,
                    overlay_role_mask: self.overlay_role_mask.as_deref(),
                    required_role_mask: self.required_role_mask,
                    cancel_flag: None,
                },
                |path, n, d| {
                    cycles.push((
                        path.iter().map(|&idx| idx as u32).collect(),
                        n.clone(),
                        d.clone(),
                    ));
                    Ok(())
                },
            )
            .map_err(Error::from_reason)?;
        Ok((stats, cycles))
    }

    fn resolve(&mut self, _env: Env, (stats, raw_cycles): Self::Output) -> Result<Self::JsValue> {
        let cycles = raw_cycles
            .into_iter()
            .map(|(indices, n, d)| AsyncOverlayCycle {
                indices,
                num: BigInt {
                    sign_bit: false,
                    words: n.to_u64_digits(),
                },
                den: BigInt {
                    sign_bit: false,
                    words: d.to_u64_digits(),
                },
            })
            .collect();
        Ok(AsyncOverlayResult { stats, cycles })
    }
}

#[cfg(feature = "napi")]
#[napi]
pub struct JointGraphSession {
    inner: Arc<RwLock<joint_dfs::JointSessionState>>,
}

#[cfg(feature = "napi")]
impl JointGraphSession {
    pub(crate) fn inner_arc(&self) -> Arc<RwLock<joint_dfs::JointSessionState>> {
        Arc::clone(&self.inner)
    }
}

#[cfg(feature = "napi")]
#[napi]
impl JointGraphSession {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self {
            inner: Arc::new(RwLock::new(joint_dfs::JointSessionState::new())),
        }
    }

    #[napi]
    pub fn reset_slots(&mut self, input: CompactJointInput) -> Result<()> {
        let mut guard = self
            .inner
            .write()
            .map_err(|_| Error::from_reason("joint graph session lock poisoned"))?;
        guard.reset_slots(input).map_err(Error::from_reason)
    }

    #[napi]
    pub fn update_slots(&mut self, delta: CompactJointDeltaInput) -> Result<bool> {
        let mut guard = self
            .inner
            .write()
            .map_err(|_| Error::from_reason("joint graph session lock poisoned"))?;
        guard.update_slots(delta).map_err(Error::from_reason)
    }

    #[napi]
    pub fn reset_and_enumerate(
        &mut self,
        env: Env,
        input: CompactJointInput,
        on_cycle: JsFunction,
    ) -> Result<EnumerationStats> {
        let mut guard = self
            .inner
            .write()
            .map_err(|_| Error::from_reason("joint graph session lock poisoned"))?;
        guard
            .reset_and_enumerate(input, |indices, n, d| {
                emit_js_cycle(&env, &on_cycle, indices, n, d).map_err(|e| e.reason)
            })
            .map_err(Error::from_reason)
    }

    #[napi]
    pub fn update_and_enumerate(
        &mut self,
        env: Env,
        delta: CompactJointDeltaInput,
        on_cycle: JsFunction,
    ) -> Result<EnumerationStats> {
        let mut guard = self
            .inner
            .write()
            .map_err(|_| Error::from_reason("joint graph session lock poisoned"))?;
        guard
            .update_and_enumerate(delta, |indices, n, d| {
                emit_js_cycle(&env, &on_cycle, indices, n, d).map_err(|e| e.reason)
            })
            .map_err(Error::from_reason)
    }

    #[napi]
    pub fn enumerate_with_overlay(
        &self,
        env: Env,
        overlay: CompactJointOverlayInput,
        on_cycle: JsFunction,
    ) -> Result<EnumerationStats> {
        let guard = self
            .inner
            .read()
            .map_err(|_| Error::from_reason("joint graph session lock poisoned"))?;
        guard
            .enumerate_with_overlay(overlay, |indices, n, d| {
                emit_js_cycle(&env, &on_cycle, indices, n, d).map_err(|e| e.reason)
            })
            .map_err(Error::from_reason)
    }

    #[napi]
    pub fn enumerate_with_overlay_async(
        &self,
        overlay: CompactJointOverlayInput,
    ) -> AsyncTask<OverlayEnumerateTask> {
        AsyncTask::new(OverlayEnumerateTask {
            session: Arc::clone(&self.inner),
            indices: overlay.indices.as_ref().to_vec(),
            has_value: overlay.has_value.as_ref().to_vec(),
            val_float: overlay.val_float.as_ref().to_vec(),
            quote_float: overlay.quote_float.as_ref().to_vec(),
            bigint_words: overlay.bigint_words.as_ref().to_vec(),
            bigint_offsets: overlay.bigint_offsets.as_ref().to_vec(),
            signal_buys: overlay.signal_buys.as_ref().to_vec(),
            signal_sells: overlay.signal_sells.as_ref().to_vec(),
            funding_tokens: overlay.funding_tokens.as_ref().to_vec(),
            funding_empty: overlay.funding_empty,
            min_spread_bps: overlay.min_spread_bps,
            max_hops: overlay.max_hops,
            allow_repeated_pools: overlay.allow_repeated_pools,
            allow_repeated_tokens: overlay.allow_repeated_tokens,
            allow_protocol_repeats: overlay.allow_protocol_repeats.unwrap_or(false),
            prefix_pruning_enabled: overlay.prefix_pruning_enabled,
            max_prefix_drawdown_bps: overlay.max_prefix_drawdown_bps,
            hop_tokens_per_step: overlay.hop_tokens_per_step,
            deadline_at_ms: overlay.deadline_at_ms,
            threads: overlay.threads,
            memory_limit_bytes: overlay.memory_limit_bytes,
            max_results: overlay.max_results,
            require_overlay_edge: overlay.require_overlay_edge.unwrap_or(false),
            overlay_role_mask: overlay.overlay_role_mask.map(|m| m.as_ref().to_vec()),
            required_role_mask: (overlay.required_role_mask.unwrap_or(0) & 0xff) as u8,
        })
    }

    #[napi]
    pub fn build_frozen_closure(
        &self,
        hub_tokens: Uint32Array,
        allow_protocol_repeats: Option<bool>,
        max_base_hops: Option<u32>,
    ) -> Result<FrozenClosureBuildStats> {
        let guard = self
            .inner
            .read()
            .map_err(|_| Error::from_reason("joint graph session lock poisoned"))?;
        let hops = max_base_hops.unwrap_or(5).clamp(1, 5) as u8;
        guard
            .build_frozen_closure_with_hops(
                hub_tokens.as_ref(),
                allow_protocol_repeats.unwrap_or(true),
                hops,
            )
            .map(Into::into)
            .map_err(Error::from_reason)
    }

    #[napi]
    pub fn build_frozen_closure_async(
        &self,
        hub_tokens: Uint32Array,
        allow_protocol_repeats: Option<bool>,
        max_base_hops: Option<u32>,
    ) -> AsyncTask<BuildFrozenClosureTask> {
        AsyncTask::new(BuildFrozenClosureTask {
            session: Arc::clone(&self.inner),
            hub_tokens: hub_tokens.as_ref().to_vec(),
            allow_protocol_repeats: allow_protocol_repeats.unwrap_or(true),
            max_base_hops: max_base_hops.unwrap_or(5).clamp(1, 5) as u8,
        })
    }

    #[napi]
    pub fn get_closure_core_pools(&self, max_pools: Option<u32>) -> Result<Vec<u32>> {
        let guard = self
            .inner
            .read()
            .map_err(|_| Error::from_reason("joint graph session lock poisoned"))?;
        Ok(guard.core_closure_pool_indices(
            max_pools.unwrap_or(closure::DEFAULT_CORE_POOLS_LIMIT as u32) as usize,
        ))
    }

    #[napi]
    pub fn prewarm_endpoint_signals(
        &self,
        max_tokens: Option<u32>,
        funding_tokens: Option<Uint32Array>,
        max_pairs_per_token: Option<u32>,
    ) -> Result<EndpointPrewarmOut> {
        let guard = self
            .inner
            .read()
            .map_err(|_| Error::from_reason("joint graph session lock poisoned"))?;
        let funding_slice: &[u32] = funding_tokens
            .as_ref()
            .map(|a| a.as_ref())
            .unwrap_or(&[]);
        guard
            .prewarm_endpoint_signals(
                max_tokens.unwrap_or(8) as usize,
                funding_slice,
                max_pairs_per_token.unwrap_or(0) as usize,
            )
            .map(Into::into)
            .map_err(Error::from_reason)
    }

    #[napi]
    pub fn prewarm_endpoint_signals_async(
        &self,
        max_tokens: Option<u32>,
        funding_tokens: Option<Uint32Array>,
        max_pairs_per_token: Option<u32>,
    ) -> AsyncTask<PrewarmEndpointSignalsTask> {
        AsyncTask::new(PrewarmEndpointSignalsTask {
            session: Arc::clone(&self.inner),
            max_tokens: max_tokens.unwrap_or(8) as usize,
            funding_tokens: funding_tokens
                .map(|a| a.as_ref().to_vec())
                .unwrap_or_default(),
            max_pairs_per_token: max_pairs_per_token.unwrap_or(0) as usize,
        })
    }

    #[napi]
    pub fn enumerate_with_frozen_closure(
        &self,
        env: Env,
        overlay: CompactJointOverlayInput,
        on_cycle: JsFunction,
    ) -> Result<EnumerationStats> {
        let guard = self
            .inner
            .read()
            .map_err(|_| Error::from_reason("joint graph session lock poisoned"))?;
        guard
            .enumerate_with_frozen_closure(overlay, |indices, n, d| {
                emit_js_cycle(&env, &on_cycle, indices, n, d).map_err(|e| e.reason)
            })
            .map_err(Error::from_reason)
    }

    #[napi]
    pub fn enumerate_with_frozen_closure_async(
        &self,
        overlay: CompactJointOverlayInput,
    ) -> AsyncTask<FrozenClosureEnumerateTask> {
        AsyncTask::new(FrozenClosureEnumerateTask {
            inner: OverlayEnumerateTask {
                session: Arc::clone(&self.inner),
                indices: overlay.indices.as_ref().to_vec(),
                has_value: overlay.has_value.as_ref().to_vec(),
                val_float: overlay.val_float.as_ref().to_vec(),
                quote_float: overlay.quote_float.as_ref().to_vec(),
                bigint_words: overlay.bigint_words.as_ref().to_vec(),
                bigint_offsets: overlay.bigint_offsets.as_ref().to_vec(),
                signal_buys: overlay.signal_buys.as_ref().to_vec(),
                signal_sells: overlay.signal_sells.as_ref().to_vec(),
                funding_tokens: overlay.funding_tokens.as_ref().to_vec(),
                funding_empty: overlay.funding_empty,
                min_spread_bps: overlay.min_spread_bps,
                max_hops: overlay.max_hops,
                allow_repeated_pools: overlay.allow_repeated_pools,
                allow_repeated_tokens: overlay.allow_repeated_tokens,
                allow_protocol_repeats: overlay.allow_protocol_repeats.unwrap_or(false),
                prefix_pruning_enabled: overlay.prefix_pruning_enabled,
                max_prefix_drawdown_bps: overlay.max_prefix_drawdown_bps,
                hop_tokens_per_step: overlay.hop_tokens_per_step,
                deadline_at_ms: overlay.deadline_at_ms,
                threads: overlay.threads,
                memory_limit_bytes: overlay.memory_limit_bytes,
                max_results: overlay.max_results,
                require_overlay_edge: overlay.require_overlay_edge.unwrap_or(false),
                overlay_role_mask: overlay.overlay_role_mask.map(|m| m.as_ref().to_vec()),
                required_role_mask: (overlay.required_role_mask.unwrap_or(0) & 0xff) as u8,
            },
        })
    }
}

#[cfg(feature = "napi")]
#[napi(object)]
pub struct FrozenClosureBuildStats {
    pub base_revision: f64,
    pub hub_count: u32,
    pub bucket_count: u32,
    pub total_paths: u32,
    pub build_ms: f64,
}

#[cfg(feature = "napi")]
impl From<closure::FrozenClosureStats> for FrozenClosureBuildStats {
    fn from(s: closure::FrozenClosureStats) -> Self {
        Self {
            base_revision: s.base_revision as f64,
            hub_count: s.hub_count,
            bucket_count: s.bucket_count,
            total_paths: s.total_paths,
            build_ms: s.build_ms,
        }
    }
}

#[cfg(feature = "napi")]
pub struct BuildFrozenClosureTask {
    session: Arc<RwLock<joint_dfs::JointSessionState>>,
    hub_tokens: Vec<u32>,
    allow_protocol_repeats: bool,
    max_base_hops: u8,
}

#[cfg(feature = "napi")]
#[napi]
impl Task for BuildFrozenClosureTask {
    type Output = FrozenClosureBuildStats;
    type JsValue = FrozenClosureBuildStats;

    fn compute(&mut self) -> Result<Self::Output> {
        let guard = self
            .session
            .read()
            .map_err(|_| Error::from_reason("joint graph session lock poisoned"))?;
        guard
            .build_frozen_closure_with_hops(
                &self.hub_tokens,
                self.allow_protocol_repeats,
                self.max_base_hops,
            )
            .map(Into::into)
            .map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[cfg(feature = "napi")]
pub struct FrozenClosureEnumerateTask {
    inner: OverlayEnumerateTask,
}

#[cfg(feature = "napi")]
#[napi]
impl Task for FrozenClosureEnumerateTask {
    type Output = (EnumerationStats, Vec<(Vec<u32>, BigUint, BigUint)>);
    type JsValue = AsyncOverlayResult;

    fn compute(&mut self) -> Result<Self::Output> {
        let guard = self
            .inner
            .session
            .read()
            .map_err(|_| Error::from_reason("joint graph session lock poisoned"))?;
        let mut cycles: Vec<(Vec<u32>, BigUint, BigUint)> = Vec::new();
        let stats = guard
            .enumerate_with_frozen_closure_slices(
                joint_dfs::CompactJointOverlaySlices {
                    indices: &self.inner.indices,
                    has_value: &self.inner.has_value,
                    val_float: &self.inner.val_float,
                    quote_float: &self.inner.quote_float,
                    bigint_words: &self.inner.bigint_words,
                    bigint_offsets: &self.inner.bigint_offsets,
                    signal_buys: &self.inner.signal_buys,
                    signal_sells: &self.inner.signal_sells,
                    funding_tokens: &self.inner.funding_tokens,
                    funding_empty: self.inner.funding_empty,
                    min_spread_bps: self.inner.min_spread_bps,
                    max_hops: self.inner.max_hops,
                    allow_repeated_pools: self.inner.allow_repeated_pools,
                    allow_repeated_tokens: self.inner.allow_repeated_tokens,
                    allow_protocol_repeats: self.inner.allow_protocol_repeats,
                    prefix_pruning_enabled: self.inner.prefix_pruning_enabled,
                    max_prefix_drawdown_bps: self.inner.max_prefix_drawdown_bps,
                    hop_tokens_per_step: self.inner.hop_tokens_per_step,
                    deadline_at_ms: self.inner.deadline_at_ms,
                    threads: self.inner.threads,
                    memory_limit_bytes: self.inner.memory_limit_bytes,
                    max_results: self.inner.max_results,
                    require_overlay_edge: self.inner.require_overlay_edge,
                    overlay_role_mask: self.inner.overlay_role_mask.as_deref(),
                    required_role_mask: self.inner.required_role_mask,
                    cancel_flag: None,
                },
                |path, n, d| {
                    cycles.push((
                        path.iter().map(|&idx| idx as u32).collect(),
                        n.clone(),
                        d.clone(),
                    ));
                    Ok(())
                },
            )
            .map_err(Error::from_reason)?;
        Ok((stats, cycles))
    }

    fn resolve(&mut self, env: Env, output: Self::Output) -> Result<Self::JsValue> {
        self.inner.resolve(env, output)
    }
}

#[cfg(feature = "napi")]
#[napi]
pub fn api_version() -> u32 {
    2
}

#[cfg(feature = "napi")]
#[napi]
pub fn wire_codec_version() -> u32 {
    u32::from(wire_codec::WIRE_VERSION)
}

#[cfg(feature = "napi")]
#[napi]
pub fn keccak256_utf8(input: String) -> String {
    keccak::keccak256_to_prefixed_hex(input.as_bytes())
}

#[cfg(feature = "napi")]
#[napi]
pub fn keccak256_hex(hex: String) -> Result<String> {
    keccak::keccak256_hex_str(&hex).map_err(Error::from_reason)
}

#[cfg(feature = "napi")]
#[napi]
pub fn keccak256_bytes(bytes: Uint8Array) -> String {
    keccak::keccak256_to_prefixed_hex(bytes.as_ref())
}

#[cfg(feature = "napi")]
#[napi]
pub fn fast_sign_eip1559_tx(input: FastSignEip1559Input) -> Result<FastSignEip1559Output> {
    fast_sign::fast_sign_eip1559_tx_impl(input).map_err(Error::from_reason)
}

#[cfg(feature = "napi")]
#[napi]
pub fn fast_sign_flashbots_header(private_key_hex: String, body_utf8: String) -> Result<String> {
    fast_sign::fast_sign_flashbots_header_impl(private_key_hex, body_utf8)
        .map_err(Error::from_reason)
}

// ============================================================================
// Flight Recorder N-API wrapper (pure Rust core lives in `flight_recorder.rs`)
// ============================================================================

#[cfg(feature = "napi")]
#[napi(object)]
#[derive(Debug, Clone)]
pub struct FlightRecorderStats {
    pub accepted_events: f64,
    pub written_events: f64,
    pub dropped_events: f64,
    pub bytes_written: f64,
    pub segments_rotated: u32,
    pub write_errors: u32,
    pub closed: bool,
}

#[cfg(feature = "napi")]
impl From<flight_recorder::FlightRecorderStats> for FlightRecorderStats {
    fn from(s: flight_recorder::FlightRecorderStats) -> Self {
        Self {
            accepted_events: s.accepted_events as f64,
            written_events: s.written_events as f64,
            dropped_events: s.dropped_events as f64,
            bytes_written: s.bytes_written as f64,
            segments_rotated: s.segments_rotated,
            write_errors: s.write_errors,
            closed: s.closed,
        }
    }
}

#[cfg(feature = "napi")]
#[napi]
pub struct NativeFlightRecorder {
    inner: Arc<flight_recorder::FlightRecorderCore>,
}

#[cfg(feature = "napi")]
impl NativeFlightRecorder {
    pub fn rust_handle(&self) -> flight_recorder::FlightRecorderHandle {
        self.inner.rust_handle()
    }

    pub(crate) fn core_arc(&self) -> Arc<flight_recorder::FlightRecorderCore> {
        Arc::clone(&self.inner)
    }
}

#[cfg(feature = "napi")]
#[napi]
impl NativeFlightRecorder {
    #[napi(constructor)]
    pub fn new(
        dir: String,
        queue_capacity: Option<u32>,
        max_segment_bytes: Option<f64>,
    ) -> Result<Self> {
        let cap = queue_capacity
            .map(|v| v as usize)
            .unwrap_or(flight_recorder::DEFAULT_QUEUE_CAPACITY);
        let seg_bytes = max_segment_bytes
            .filter(|v| v.is_finite() && *v >= flight_recorder::MIN_SEGMENT_BYTES as f64)
            .map(|v| v as u64)
            .unwrap_or(flight_recorder::DEFAULT_MAX_SEGMENT_BYTES);
        let inner = flight_recorder::FlightRecorderCore::open(PathBuf::from(dir), cap, seg_bytes)
            .map_err(Error::from_reason)?;
        Ok(Self {
            inner: Arc::new(inner),
        })
    }

    #[napi]
    pub fn allocate_trace_id(&self) -> f64 {
        self.inner.allocate_trace_id() as f64
    }

    #[napi]
    #[allow(clippy::too_many_arguments)]
    pub fn record_event(
        &self,
        trace_id: f64,
        timestamp_ns: Option<BigInt>,
        elapsed_us: u32,
        target_block: f64,
        stage_id: u32,
        source_kind: u32,
        stall_code: u32,
        flags: u32,
        victim_key: String,
        payload_utf8: Option<String>,
    ) -> bool {
        let handle = self.inner.rust_handle();
        if !trace_id.is_finite() || trace_id < 0.0 || !target_block.is_finite() || target_block < 0.0
        {
            handle.record_dropped();
            return false;
        }
        let ts_ns = timestamp_ns.map(|bi| {
            let (_, val, _) = bi.get_u64();
            val
        });
        handle.record_utf8_payload(
            trace_id as u64,
            ts_ns,
            elapsed_us,
            target_block as u64,
            (stage_id & 0xFF) as u8,
            (source_kind & 0xFF) as u8,
            (stall_code & 0xFFFF) as u16,
            (flags & 0xFFFF) as u16,
            &victim_key,
            payload_utf8.as_deref(),
        )
    }

    #[napi]
    #[allow(clippy::too_many_arguments)]
    pub fn record_raw_payload(
        &self,
        trace_id: f64,
        timestamp_ns: Option<BigInt>,
        elapsed_us: u32,
        target_block: f64,
        stage_id: u32,
        source_kind: u32,
        stall_code: u32,
        flags: u32,
        victim_key: String,
        payload: Buffer,
    ) -> bool {
        let handle = self.inner.rust_handle();
        if !trace_id.is_finite() || trace_id < 0.0 || !target_block.is_finite() || target_block < 0.0
        {
            handle.record_dropped();
            return false;
        }
        let ts_ns = timestamp_ns.map(|bi| {
            let (_, val, _) = bi.get_u64();
            val
        });
        handle.record_raw_bytes(
            trace_id as u64,
            ts_ns,
            elapsed_us,
            target_block as u64,
            (stage_id & 0xFF) as u8,
            (source_kind & 0xFF) as u8,
            (stall_code & 0xFFFF) as u16,
            (flags & 0xFFFF) as u16,
            &victim_key,
            payload.as_ref(),
        )
    }

    #[napi]
    pub fn stats(&self) -> FlightRecorderStats {
        self.inner.snapshot_stats().into()
    }

    #[napi]
    pub fn flush(&self) -> bool {
        self.inner.flush(Duration::from_secs(5))
    }

    #[napi]
    pub fn close(&self) -> FlightRecorderStats {
        self.inner.close().into()
    }
}

#[cfg(feature = "napi")]
#[napi(object)]
pub struct WarmedTokenEndpointPairsOut {
    pub token: u32,
    pub buy_slots: Vec<u32>,
    pub sell_slots: Vec<u32>,
    pub spreads: Vec<f64>,
}

#[cfg(feature = "napi")]
#[napi(object)]
pub struct EndpointPrewarmOut {
    pub base_revision: f64,
    pub warmed_tokens: u32,
    pub liquidity_hubs: Vec<u32>,
    pub pairs_by_token: Vec<WarmedTokenEndpointPairsOut>,
    pub elapsed_ms: f64,
}

#[cfg(feature = "napi")]
impl From<joint_dfs::EndpointPrewarmResult> for EndpointPrewarmOut {
    fn from(res: joint_dfs::EndpointPrewarmResult) -> Self {
        Self {
            base_revision: res.base_revision as f64,
            warmed_tokens: res.warmed_tokens,
            liquidity_hubs: res.liquidity_hubs,
            pairs_by_token: res
                .pairs_by_token
                .into_iter()
                .map(|p| WarmedTokenEndpointPairsOut {
                    token: p.token,
                    buy_slots: p.buy_slots,
                    sell_slots: p.sell_slots,
                    spreads: p.spreads,
                })
                .collect(),
            elapsed_ms: res.elapsed_ms,
        }
    }
}

#[cfg(feature = "napi")]
pub struct PrewarmEndpointSignalsTask {
    session: Arc<RwLock<joint_dfs::JointSessionState>>,
    max_tokens: usize,
    funding_tokens: Vec<u32>,
    max_pairs_per_token: usize,
}

#[cfg(feature = "napi")]
#[napi]
impl Task for PrewarmEndpointSignalsTask {
    type Output = EndpointPrewarmOut;
    type JsValue = EndpointPrewarmOut;

    fn compute(&mut self) -> Result<Self::Output> {
        let guard = self
            .session
            .read()
            .map_err(|_| Error::from_reason("joint graph session lock poisoned"))?;
        guard
            .prewarm_endpoint_signals(
                self.max_tokens,
                &self.funding_tokens,
                self.max_pairs_per_token,
            )
            .map(Into::into)
            .map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

// ============================================================================
// Pure Rust R2 receipt & RuntimeHopFailed thin synchronous N-API wrappers
// ============================================================================

#[cfg(feature = "napi")]
#[napi(object)]
pub struct RuntimeHopFailedDecoded {
    pub hop: String,
    pub call_target: String,
    pub flow_hash: String,
    pub reason: String,
}

#[cfg(feature = "napi")]
#[napi(object)]
pub struct StartupPrefixFailureOut {
    pub hop: i32,
    pub call_target: String,
    pub reason: String,
}

#[cfg(feature = "napi")]
#[napi(object)]
pub struct RawReceiptLogInput {
    pub address: String,
    pub topics: Vec<String>,
    pub data: String,
}

#[cfg(feature = "napi")]
#[napi(object)]
pub struct StartupPrefixReceiptOut {
    pub hop: i32,
    pub amount_in: String,
    pub amount_spent: String,
    pub amount_out: String,
}

#[cfg(feature = "napi")]
#[napi(object)]
pub struct NodeProgramQuoteReceiptOut {
    pub before: Vec<String>,
    pub after: Vec<String>,
    pub output: Option<String>,
}

#[cfg(feature = "napi")]
fn parse_u256_str(raw: &str, label: &str) -> Result<alloy_primitives::U256> {
    let trimmed = raw.trim();
    if let Some(hex_part) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        alloy_primitives::U256::from_str_radix(hex_part, 16)
            .map_err(|_| Error::from_reason(format!("invalid hex U256 for {label}")))
    } else {
        alloy_primitives::U256::from_str_radix(trimmed, 10)
            .map_err(|_| Error::from_reason(format!("invalid decimal U256 for {label}")))
    }
}

#[cfg(feature = "napi")]
fn parse_biguint_str(raw: &str, label: &str) -> Result<BigUint> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(BigUint::from(0u32));
    }
    if let Some(hex_part) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        BigUint::parse_bytes(hex_part.as_bytes(), 16)
            .ok_or_else(|| Error::from_reason(format!("invalid hex BigUint for {label}")))
    } else {
        BigUint::parse_bytes(trimmed.as_bytes(), 10)
            .ok_or_else(|| Error::from_reason(format!("invalid decimal BigUint for {label}")))
    }
}

#[cfg(feature = "napi")]
#[napi]
pub fn decode_runtime_hop_failed(
    raw_hex: String,
    key_hex: String,
    require_zero_hop: Option<bool>,
) -> Option<RuntimeHopFailedDecoded> {
    let decoded = r2_receipt_decode::decode_runtime_hop_failed_hex(
        &raw_hex,
        &key_hex,
        require_zero_hop.unwrap_or(false),
    )?;
    Some(RuntimeHopFailedDecoded {
        hop: decoded.hop.to_string(),
        call_target: r2_receipt_decode::encode_prefixed_hex(&decoded.call_target),
        flow_hash: r2_receipt_decode::encode_prefixed_hex(&decoded.flow_hash),
        reason: r2_receipt_decode::encode_prefixed_hex(&decoded.reason),
    })
}

#[cfg(feature = "napi")]
#[napi]
pub fn decode_startup_prefix_failure(
    raw_hex: String,
    error_data: Option<String>,
    key_hex: String,
    diagnostic_flow_hashes: Vec<String>,
    legs_len: u32,
) -> Option<StartupPrefixFailureOut> {
    let decoded = r2_receipt_decode::decode_startup_prefix_failure(
        &raw_hex,
        error_data.as_deref(),
        &key_hex,
        &diagnostic_flow_hashes,
        legs_len as usize,
    )?;
    Some(StartupPrefixFailureOut {
        hop: decoded.hop,
        call_target: decoded.call_target,
        reason: decoded.reason,
    })
}

#[cfg(feature = "napi")]
#[napi]
pub fn decode_startup_prefix_receipts(
    logs: Vec<RawReceiptLogInput>,
    recorder_hex: String,
    expected_amount: String,
    funding_context: u32,
    legs_len: u32,
) -> Result<Vec<StartupPrefixReceiptOut>> {
    let expected = parse_u256_str(&expected_amount, "expected_amount")?;
    let raw_logs: Vec<r2_receipt_decode::RawReceiptLog> = logs
        .into_iter()
        .map(|l| r2_receipt_decode::RawReceiptLog {
            address: l.address,
            topics: l.topics,
            data: l.data,
        })
        .collect();
    let decoded = r2_receipt_decode::decode_startup_prefix_receipts(
        &raw_logs,
        &recorder_hex,
        expected,
        funding_context as usize,
        legs_len as usize,
    )
    .map_err(|e| Error::from_reason(e.to_string()))?;
    Ok(decoded
        .into_iter()
        .map(|r| StartupPrefixReceiptOut {
            hop: r.hop,
            amount_in: r.amount_in.to_string(),
            amount_spent: r.amount_spent.to_string(),
            amount_out: r.amount_out.to_string(),
        })
        .collect())
}

#[cfg(feature = "napi")]
#[napi]
pub fn decode_node_program_quote_receipt(
    data_hex: String,
    key_hex: String,
    recorder_hex: String,
    flow_hash_hex: String,
    expected_tag_hex: Option<String>,
    observation_count: u32,
    output_words: Option<u32>,
) -> Result<NodeProgramQuoteReceiptOut> {
    let decoded = r2_receipt_decode::decode_node_program_quote_receipt(
        &data_hex,
        &key_hex,
        &recorder_hex,
        &flow_hash_hex,
        expected_tag_hex.as_deref(),
        observation_count as usize,
        output_words.map(|w| w as usize),
    )
    .map_err(|e| Error::from_reason(e.to_string()))?;
    Ok(NodeProgramQuoteReceiptOut {
        before: decoded.before.into_iter().map(|v| v.to_string()).collect(),
        after: decoded.after.into_iter().map(|v| v.to_string()).collect(),
        output: decoded
            .output
            .map(|b| r2_receipt_decode::encode_prefixed_hex(&b)),
    })
}

// ============================================================================
// Pure Rust authoritative R3a seat selector thin synchronous N-API wrappers
// ============================================================================

#[cfg(feature = "napi")]
#[napi(object)]
pub struct R3aSeatCandidateJs {
    pub edge_ids: Vec<String>,
    pub pool_set_key: Option<String>,
    pub spread_bps: f64,
    pub capacity_weth: Option<String>,
    pub pre_filter_reason: Option<String>,
}

#[cfg(feature = "napi")]
#[napi(object)]
pub struct R3aSeatSelectionInputJs {
    pub candidates: Vec<R3aSeatCandidateJs>,
    pub max_cycles: u32,
    pub distinct_scan_cap: Option<u32>,
    pub has_capacity: Option<bool>,
    pub incumbent_route_keys: Option<Vec<String>>,
    pub synthesized_incumbent: Option<R3aSeatCandidateJs>,
}

#[cfg(feature = "napi")]
#[napi(object)]
pub struct R3aSeatSelectionOutputJs {
    pub selected_indices: Vec<i32>,
    pub distinct_pool_count: u32,
    pub filter_reasons: Vec<Option<String>>,
}

#[cfg(feature = "napi")]
fn convert_seat_candidate(c: R3aSeatCandidateJs) -> Result<closure::R3aSeatCandidateInput> {
    let capacity_weth = match c.capacity_weth.as_deref() {
        Some(raw) => parse_biguint_str(raw, "capacity_weth")?,
        None => BigUint::from(0u32),
    };
    let pre_filter_reason = match c.pre_filter_reason.as_deref() {
        Some(raw) if !raw.is_empty() => Some(
            closure::R3aFilterReason::from_str_opt(raw)
                .ok_or_else(|| Error::from_reason(format!("unknown pre_filter_reason: {raw}")))?,
        ),
        _ => None,
    };
    Ok(closure::R3aSeatCandidateInput {
        edge_ids: c.edge_ids,
        pool_set_key: c.pool_set_key.unwrap_or_default(),
        spread_bps: c.spread_bps,
        capacity_weth,
        pre_filter_reason,
    })
}

#[cfg(feature = "napi")]
#[napi]
pub fn canonical_cycle_route_key(edge_ids: Vec<String>) -> String {
    closure::canonical_cycle_route_key(&edge_ids)
}

#[cfg(feature = "napi")]
#[napi]
pub fn select_r3a_seats(input: R3aSeatSelectionInputJs) -> Result<R3aSeatSelectionOutputJs> {
    let mut candidates = Vec::with_capacity(input.candidates.len());
    for c in input.candidates {
        candidates.push(convert_seat_candidate(c)?);
    }
    let synthesized_incumbent = match input.synthesized_incumbent {
        Some(c) => Some(convert_seat_candidate(c)?),
        None => None,
    };
    let cfg = closure::R3aSeatSelectionConfig {
        max_cycles: input.max_cycles as usize,
        distinct_scan_cap: input.distinct_scan_cap.unwrap_or(0) as usize,
        has_capacity: input.has_capacity.unwrap_or(false),
        incumbent_route_keys: input.incumbent_route_keys.unwrap_or_default(),
        synthesized_incumbent,
    };
    let out = closure::select_r3a_seats(&candidates, &cfg);
    Ok(R3aSeatSelectionOutputJs {
        selected_indices: out.selected_indices,
        distinct_pool_count: out.distinct_pool_count as u32,
        filter_reasons: out
            .filter_reasons
            .into_iter()
            .map(|opt| opt.map(|r| r.as_str().to_string()))
            .collect(),
    })
}

// ============================================================================
// Pure-Rust Solidity Revert ABI & Runtime-Hop Thin N-API Wrappers (`G10-2`)
// ============================================================================

#[cfg(feature = "napi")]
#[napi(object)]
pub struct SolidityRevertDecodedJs {
    pub kind: String,
    pub message: Option<String>,
    pub panic_code: Option<String>,
}

#[cfg(feature = "napi")]
#[napi]
pub fn decode_solidity_revert_hex(raw_hex: String) -> Option<SolidityRevertDecodedJs> {
    match r2_receipt_decode::decode_solidity_revert_hex(&raw_hex)? {
        r2_receipt_decode::SolidityRevertDecoded::Error(msg) => Some(SolidityRevertDecodedJs {
            kind: "error".to_string(),
            message: Some(msg),
            panic_code: None,
        }),
        r2_receipt_decode::SolidityRevertDecoded::Panic(code) => Some(SolidityRevertDecodedJs {
            kind: "panic".to_string(),
            message: None,
            panic_code: Some(format!("0x{code:x}")),
        }),
    }
}

#[cfg(feature = "napi")]
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RevertPlanNodeParamsJson {
    #[serde(default)]
    legs: Option<String>,
}

#[cfg(feature = "napi")]
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RevertPlanNodeJson {
    adapter_id: String,
    amount: String,
    #[serde(default)]
    legs_json: Option<String>,
    #[serde(default)]
    params: Option<RevertPlanNodeParamsJson>,
    #[serde(default)]
    children: Vec<RevertPlanNodeJson>,
}

#[cfg(feature = "napi")]
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RevertPlanJson {
    root: RevertPlanNodeJson,
    flash_amount: String,
}

#[cfg(feature = "napi")]
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RevertEdgeJson {
    target: String,
    token_in: String,
    token_out: String,
}

#[cfg(feature = "napi")]
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RevertCallFrameJson {
    #[serde(rename = "type", default)]
    call_type: Option<String>,
    #[serde(default)]
    from: Option<String>,
    #[serde(default)]
    to: Option<String>,
    #[serde(default)]
    input: Option<String>,
    #[serde(default)]
    output: Option<String>,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    calls: Vec<RevertCallFrameJson>,
}

#[cfg(feature = "napi")]
fn convert_revert_plan_node(n: RevertPlanNodeJson) -> Result<r2_receipt_decode::RevertPlanNode> {
    let amount = parse_u256_str(&n.amount, "planNode.amount")?;
    let legs_json = n.legs_json.or_else(|| n.params.and_then(|p| p.legs));
    let mut children = Vec::with_capacity(n.children.len());
    for c in n.children {
        children.push(convert_revert_plan_node(c)?);
    }
    Ok(r2_receipt_decode::RevertPlanNode {
        adapter_id: n.adapter_id,
        amount,
        legs_json,
        children,
    })
}

#[cfg(feature = "napi")]
fn convert_revert_call_frame(f: RevertCallFrameJson) -> r2_receipt_decode::RevertCallFrame {
    r2_receipt_decode::RevertCallFrame {
        call_type: f.call_type,
        from: f.from,
        to: f.to,
        input: f.input,
        output: f.output,
        error: f.error,
        calls: f.calls.into_iter().map(convert_revert_call_frame).collect(),
    }
}

#[cfg(feature = "napi")]
#[napi]
pub fn reverted_runtime_hop_native(
    plan_json: String,
    edges_json: String,
    trace_json: String,
    executor: String,
) -> Result<Option<u32>> {
    let plan_j: RevertPlanJson = serde_json::from_str(&plan_json)
        .map_err(|e| Error::from_reason(format!("invalid RevertPlan JSON: {e}")))?;
    let edges_j: Vec<RevertEdgeJson> = serde_json::from_str(&edges_json)
        .map_err(|e| Error::from_reason(format!("invalid RevertEdge[] JSON: {e}")))?;
    let trace_j: RevertCallFrameJson = serde_json::from_str(&trace_json)
        .map_err(|e| Error::from_reason(format!("invalid RevertCallFrame JSON: {e}")))?;
    let plan = r2_receipt_decode::RevertPlan {
        root: convert_revert_plan_node(plan_j.root)?,
        flash_amount: parse_u256_str(&plan_j.flash_amount, "plan.flashAmount")?,
    };
    let edges: Vec<r2_receipt_decode::RevertEdge> = edges_j
        .into_iter()
        .map(|e| r2_receipt_decode::RevertEdge {
            target: e.target,
            token_in: e.token_in,
            token_out: e.token_out,
        })
        .collect();
    let trace = convert_revert_call_frame(trace_j);
    Ok(
        r2_receipt_decode::reverted_runtime_hop(&plan, &edges, &trace, &executor)
            .map(|idx| idx as u32),
    )
}

#[cfg(feature = "napi")]
#[napi]
pub fn patch_cycle_template_bytes(
    template_bytes: Buffer,
    amount_in_dec: String,
    amount_offsets16: Vec<u32>,
    amount_offsets32: Vec<u32>,
    min_return_offsets32: Option<Vec<u32>>,
    min_return_dec: Option<String>,
) -> Result<Option<Buffer>> {
    let off16: Vec<usize> = amount_offsets16.into_iter().map(|v| v as usize).collect();
    let off32: Vec<usize> = amount_offsets32.into_iter().map(|v| v as usize).collect();
    let min32: Vec<usize> = min_return_offsets32
        .unwrap_or_default()
        .into_iter()
        .map(|v| v as usize)
        .collect();
    Ok(hot_pipeline::patch_cycle_template_bytes_str(
        template_bytes.as_ref(),
        &amount_in_dec,
        &off16,
        &off32,
        &min32,
        min_return_dec.as_deref(),
    )
    .map(Buffer::from))
}

#[cfg(feature = "napi")]
#[derive(serde::Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ReadJournalOptionsJson {
    #[serde(default)]
    require_close_marker: bool,
    #[serde(default)]
    require_lifecycle_coverage: bool,
    #[serde(default)]
    from_block: Option<f64>,
    #[serde(default)]
    to_block: Option<f64>,
}

#[cfg(feature = "napi")]
#[napi]
pub fn read_state_stream_journal_segments(
    first_segment_path: String,
    options_json: Option<String>,
) -> Result<String> {
    let parsed_opts: ReadJournalOptionsJson = match options_json
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => serde_json::from_str(raw)
            .map_err(|e| Error::from_reason(format!("invalid journal read options: {e}")))?,
        None => ReadJournalOptionsJson::default(),
    };
    let opts = state_stream_journal::core::StreamParserOptions {
        from_block: parsed_opts.from_block,
        to_block: parsed_opts.to_block,
        require_close_marker: parsed_opts.require_close_marker,
        require_lifecycle_coverage: parsed_opts.require_lifecycle_coverage,
        ..state_stream_journal::core::StreamParserOptions::default()
    };
    let now_ms = state_stream_journal::disk_writer::system_now_unix_ms();
    let out = state_stream_journal::disk_writer::read_journal_segments(
        std::path::Path::new(&first_segment_path),
        opts,
        now_ms,
    )
    .map_err(|e| Error::from_reason(format!("read journal segments failed: {e}")))?;

    let mut frame_keys = Vec::new();
    for b in &out.bundles {
        for f in &b.frames {
            let sn = f
                .get("streamName")
                .and_then(state_stream_journal::core::CoreNode::as_str)
                .unwrap_or(&b.stream_name);
            let ep = f
                .get("connectionEpoch")
                .and_then(state_stream_journal::core::CoreNode::as_safe_i64)
                .unwrap_or(1);
            let seq = f
                .get("seq")
                .and_then(state_stream_journal::core::CoreNode::as_safe_i64)
                .unwrap_or(0);
            frame_keys.push(format!("{sn}|{ep}|{seq}"));
        }
    }
    let resp = serde_json::json!({
        "completenessStatus": out.completeness_status,
        "hasIncompleteData": out.has_incomplete_data,
        "truncated": out.truncated,
        "frameKeys": frame_keys,
        "segmentsRead": out.segment_files_read.len(),
        "segmentFilesRead": out.segment_files_read,
        "counts": {
            "totalLines": out.stats.total_lines,
            "policyLines": out.stats.policy_lines,
            "parsedFrames": out.stats.parsed_frames,
            "unparentedFrames": out.stats.unparented_frames,
            "lifecycleLines": out.stats.lifecycle_lines,
            "keepaliveLines": out.stats.keepalive_lines,
            "connectivityLines": out.stats.connectivity_lines,
            "gapMarkerLines": out.stats.gap_marker_lines,
            "malformedLines": out.stats.malformed_lines,
            "truncatedTailLines": out.stats.truncated_tail_lines,
            "duplicateFramesSkipped": out.stats.duplicate_frames_skipped,
            "missingLifecycleFrames": out.stats.missing_lifecycle_frames,
            "blocksCovered": out.stats.blocks_covered,
            "streamsCovered": out.stats.streams_covered,
        },
        "keepaliveEvents": out.keepalive_events,
        "connectivityEvents": out.connectivity_events,
        "recordingGaps": out.recording_gaps,
        "closeMarker": out.close_marker,
    });
    serde_json::to_string(&resp)
        .map_err(|e| Error::from_reason(format!("serialize journal readback failed: {e}")))
}

#[cfg(feature = "napi")]
#[napi]
pub fn replay_recorded_jsonl_segments(
    first_segment_path: String,
    options_json: Option<String>,
) -> Result<String> {
    let req_opt: Option<ws_stream::ReplayJournalRequest> = match options_json
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => Some(
            serde_json::from_str(raw)
                .map_err(|e| Error::from_reason(format!("invalid ReplayJournalRequest: {e}")))?,
        ),
        None => None,
    };
    let res = ws_stream::replay_recorded_jsonl_segments(&first_segment_path, req_opt)
        .map_err(Error::from_reason)?;
    serde_json::to_string(&res)
        .map_err(|e| Error::from_reason(format!("serialize ReplayJournalResult: {e}")))
}

#[cfg(feature = "napi")]
#[napi]
pub fn replay_block_frames_bin(payload: Buffer) -> Result<String> {
    let res = ws_stream::replay_block_frames_bin(payload.as_ref()).map_err(Error::from_reason)?;
    serde_json::to_string(&res)
        .map_err(|e| Error::from_reason(format!("serialize ReplayJournalResult: {e}")))
}

#[cfg(feature = "napi")]
#[napi]
pub fn get_state_stream_runtime_stats(options_json: Option<String>) -> Result<String> {
    #[derive(serde::Deserialize, Default)]
    #[serde(rename_all = "camelCase")]
    struct RuntimeStatsOptions {
        #[serde(default)]
        exercise_bulk_yield: bool,
        #[serde(default)]
        saturate_hot: bool,
        #[serde(default)]
        bulk_chunks: Option<usize>,
    }
    let opts = options_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<RuntimeStatsOptions>(raw).ok())
        .unwrap_or_default();
    let hot_pool = revm_core::shared_hot_pool();
    let bulk_pool = revm_core::shared_bulk_pool();
    let hot_workers = revm_core::hot_pool_threads();
    let bulk_workers = bulk_pool.current_num_threads();
    let exercise = opts.exercise_bulk_yield || opts.saturate_hot;
    let mut bulk_yielded = false;
    let mut bulk_chunks_run_while_hot: usize = 0;
    let mut bulk_completed_after_hot: usize = 0;
    if exercise {
        let chunks = opts.bulk_chunks.unwrap_or(12).clamp(1, 64);
        let observed_yield = Arc::new(AtomicBool::new(false));
        let run_while_hot = Arc::new(AtomicUsize::new(0));
        let completed_after = Arc::new(AtomicUsize::new(0));
        let (hot_entered_tx, hot_entered_rx) = mpsc::sync_channel::<()>(hot_workers.max(1));
        for _ in 0..hot_workers.max(1) {
            let tx = hot_entered_tx.clone();
            hot_pool.spawn(move || {
                let _guard = revm_core::HotInFlightGuard::enter();
                let _ = tx.send(());
                thread::sleep(Duration::from_millis(25));
            });
        }
        for _ in 0..hot_workers.max(1) {
            let _ = hot_entered_rx.recv_timeout(Duration::from_millis(200));
        }
        let (done_tx, done_rx) = mpsc::sync_channel::<()>(chunks);
        for _ in 0..chunks {
            let oy = Arc::clone(&observed_yield);
            let rwh = Arc::clone(&run_while_hot);
            let ca = Arc::clone(&completed_after);
            let tx = done_tx.clone();
            bulk_pool.spawn(move || {
                if revm_core::is_hot_in_flight() {
                    oy.store(true, Ordering::Release);
                }
                revm_core::pause_bulk_if_hot_in_flight(Some(
                    std::time::Instant::now() + Duration::from_millis(250),
                ));
                if revm_core::is_hot_in_flight() {
                    rwh.fetch_add(1, Ordering::AcqRel);
                } else {
                    ca.fetch_add(1, Ordering::AcqRel);
                }
                let _ = tx.send(());
            });
        }
        for _ in 0..chunks {
            let _ = done_rx.recv_timeout(Duration::from_millis(400));
        }
        bulk_yielded = observed_yield.load(Ordering::Acquire);
        bulk_chunks_run_while_hot = run_while_hot.load(Ordering::Acquire);
        bulk_completed_after_hot = completed_after.load(Ordering::Acquire);
    }
    let stats = serde_json::json!({
        "hotPoolThreads": hot_workers,
        "bulkPoolThreads": bulk_workers,
        "hotInFlight": revm_core::is_hot_in_flight(),
        "bulkYieldObserved": bulk_yielded,
        "rustlsProvider": "ring",
        "r2Limit": 400,
        "enumLimit": 112,
        "seats": 28,
        "coarse": 6,
        "fine": 4,
        "packing": true,
        "hotWorkers": hot_workers,
        "bulkWorkers": bulk_workers,
        "wsWorkers": 1,
        "learnerCalls": 0,
        "legacyWarmups": 0,
        "bulkChunksRunWhileHot": bulk_chunks_run_while_hot,
        "bulkCompletedAfterHot": bulk_completed_after_hot,
        "jsonlWriters": ["state_stream_journal"],
        "legacyCacheLookups": 0,
    });
    serde_json::to_string(&stats)
        .map_err(|e| Error::from_reason(format!("serialize runtime stats: {e}")))
}

#[cfg(feature = "napi")]
#[napi]
pub fn round_trip_warm_profitable_candidates_json(payload_json: String) -> Result<String> {
    #[derive(serde::Serialize, serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct WarmCandidateTransport {
        #[serde(flatten)]
        candidate: state_stream_contracts::WarmProfitableCandidatePayload,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        meta: Option<state_stream_journal::core::CoreNode>,
    }
    let items: Vec<WarmCandidateTransport> = serde_json::from_str(&payload_json)
        .map_err(|e| Error::from_reason(format!("invalid WarmProfitableCandidatePayload[]: {e}")))?;
    serde_json::to_string(&items)
        .map_err(|e| Error::from_reason(format!("serialize WarmProfitableCandidatePayload[]: {e}")))
}

// ============================================================================
// Wave C Thin N-API `NapiEventSink` & `NativeStateStreamRuntime`
// ============================================================================

#[cfg(feature = "napi")]
type NarrowEventTsfn = ThreadsafeFunction<String, ErrorStrategy::Fatal>;

#[cfg(feature = "napi")]
struct NapiEventSink {
    on_profit_or_rfq: Option<NarrowEventTsfn>,
    on_compile_cold: Option<NarrowEventTsfn>,
    on_revoke: Option<NarrowEventTsfn>,
    pending_tsfn_callbacks: Arc<AtomicU64>,
}

#[cfg(feature = "napi")]
impl NapiEventSink {
    #[inline]
    fn dispatch_tsfn(&self, tsfn: &NarrowEventTsfn, json: String) {
        self.pending_tsfn_callbacks.fetch_add(1, Ordering::AcqRel);
        if tsfn.call(json, ThreadsafeFunctionCallMode::NonBlocking) != Status::Ok {
            self.pending_tsfn_callbacks.fetch_sub(1, Ordering::AcqRel);
        }
    }
}

#[cfg(feature = "napi")]
impl state_stream_contracts::StateStreamEventSink for NapiEventSink {
    fn on_profit_or_rfq_handoff(&self, event: state_stream_contracts::ProfitOrRfqHandoffEvent) {
        if let Some(ref tsfn) = self.on_profit_or_rfq {
            if let Ok(json) = serde_json::to_string(&event) {
                self.dispatch_tsfn(tsfn, json);
            }
        }
    }

    fn on_compile_cold_routes(&self, event: state_stream_contracts::ColdCompileEvent) {
        if let Some(ref tsfn) = self.on_compile_cold {
            if let Ok(json) = serde_json::to_string(&event) {
                self.dispatch_tsfn(tsfn, json);
            }
        }
    }

    fn on_revoke(&self, event: state_stream_contracts::RevokeBundleEvent) {
        if let Some(ref tsfn) = self.on_revoke {
            if let Ok(json) = serde_json::to_string(&event) {
                self.dispatch_tsfn(tsfn, json);
            }
        }
    }
}

#[cfg(feature = "napi")]
fn build_unref_string_tsfn(
    env: &Env,
    func: JsFunction,
    pending_tsfn_callbacks: Arc<AtomicU64>,
) -> Result<NarrowEventTsfn> {
    let mut tsfn: NarrowEventTsfn = func.create_threadsafe_function(
        0,
        move |ctx: ThreadSafeCallContext<String>| {
            pending_tsfn_callbacks.fetch_sub(1, Ordering::AcqRel);
            let s = ctx.env.create_string(&ctx.value)?;
            Ok(vec![s])
        },
    )?;
    tsfn.unref(env)?;
    Ok(tsfn)
}

#[cfg(feature = "napi")]
#[inline]
fn f64_to_u64_clamped(v: f64) -> u64 {
    if v.is_finite() && v > 0.0 {
        v as u64
    } else {
        0
    }
}

#[cfg(feature = "napi")]
#[napi]
pub struct NativeStateStreamRuntime {
    core: Arc<
        ws_stream::StateStreamRuntimeCore<
            state_stream_contracts::SystemClock,
            ws_stream::SwappableEventSink,
        >,
    >,
    sink: Arc<ws_stream::SwappableEventSink>,
    pending_tsfn_callbacks: Arc<AtomicU64>,
}

#[cfg(feature = "napi")]
#[napi]
impl NativeStateStreamRuntime {
    #[napi(constructor)]
    pub fn new(
        config_json: String,
        revm_engine: Option<&MdbxRevmEngine>,
        flight_recorder: Option<&NativeFlightRecorder>,
    ) -> Result<Self> {
        let cfg: state_stream_contracts::StateStreamRuntimeConfig =
            serde_json::from_str(&config_json).map_err(|e| {
                Error::from_reason(format!("invalid StateStreamRuntimeConfig JSON: {e}"))
            })?;
        let revm_core = match revm_engine {
            Some(eng) => eng.core(),
            None => Arc::new(
                revm_core::RevmCoreInner::new_memory_only_inproc(4).map_err(Error::from_reason)?,
            ),
        };
        let fr_arc = flight_recorder.map(NativeFlightRecorder::core_arc);
        let hot_engine = Arc::new(
            hot_pipeline::HotPipelineEngine::new(cfg.clone(), revm_core, fr_arc.clone())
                .map_err(Error::from_reason)?,
        );
        let sink = Arc::new(ws_stream::SwappableEventSink::noop());
        let core = ws_stream::StateStreamRuntimeCore::new(
            cfg,
            Arc::new(state_stream_contracts::SystemClock),
            Arc::clone(&sink),
            hot_engine,
            fr_arc,
        )
        .map_err(Error::from_reason)?;
        Ok(Self {
            core,
            sink,
            pending_tsfn_callbacks: Arc::new(AtomicU64::new(0)),
        })
    }

    #[napi]
    pub fn set_callbacks(
        &self,
        env: Env,
        on_profit_or_rfq: Option<JsFunction>,
        on_compile: Option<JsFunction>,
        on_revoke: Option<JsFunction>,
    ) -> Result<()> {
        let on_profit_tsfn = on_profit_or_rfq
            .map(|f| build_unref_string_tsfn(&env, f, Arc::clone(&self.pending_tsfn_callbacks)))
            .transpose()?;
        let on_compile_tsfn = on_compile
            .map(|f| build_unref_string_tsfn(&env, f, Arc::clone(&self.pending_tsfn_callbacks)))
            .transpose()?;
        let on_revoke_tsfn = on_revoke
            .map(|f| build_unref_string_tsfn(&env, f, Arc::clone(&self.pending_tsfn_callbacks)))
            .transpose()?;
        if on_profit_tsfn.is_none() && on_compile_tsfn.is_none() && on_revoke_tsfn.is_none() {
            self.sink
                .replace(Arc::new(state_stream_contracts::NoopEventSink));
        } else {
            self.sink.replace(Arc::new(NapiEventSink {
                on_profit_or_rfq: on_profit_tsfn,
                on_compile_cold: on_compile_tsfn,
                on_revoke: on_revoke_tsfn,
                pending_tsfn_callbacks: Arc::clone(&self.pending_tsfn_callbacks),
            }));
        }
        Ok(())
    }

    #[napi]
    pub fn set_custom_tls_ca_pem(&self, pem: Option<String>) -> Result<bool> {
        self.core
            .set_custom_tls_ca_pem(pem)
            .map_err(Error::from_reason)?;
        Ok(true)
    }

    #[napi]
    pub fn start(
        &self,
        env: Env,
        on_profit_or_rfq: Option<JsFunction>,
        on_compile: Option<JsFunction>,
        on_revoke: Option<JsFunction>,
    ) -> Result<bool> {
        if on_profit_or_rfq.is_some() || on_compile.is_some() || on_revoke.is_some() {
            self.set_callbacks(env, on_profit_or_rfq, on_compile, on_revoke)?;
        }
        Ok(self.core.start())
    }

    #[napi]
    pub fn stop(&self) -> Result<String> {
        let summary = self.core.stop();
        serde_json::to_string(&summary)
            .map_err(|e| Error::from_reason(format!("serialize stop summary: {e}")))
    }

    #[napi]
    pub fn stop_ingestion(&self) -> Result<String> {
        let summary = self.core.stop_ingestion();
        serde_json::to_string(&summary)
            .map_err(|e| Error::from_reason(format!("serialize stopIngestion summary: {e}")))
    }

    #[napi]
    pub fn close_journal(&self) -> Result<String> {
        let metrics = self.core.close_journal();
        serde_json::to_string(&metrics)
            .map_err(|e| Error::from_reason(format!("serialize closeJournal metrics: {e}")))
    }

    #[napi]
    pub fn pending_tsfn_callbacks(&self) -> u32 {
        u32::try_from(self.pending_tsfn_callbacks.load(Ordering::Acquire)).unwrap_or(u32::MAX)
    }

    #[napi]
    pub fn record_shutdown_drain_gap(&self, dropped_count: u32, reason: String) {
        self.core
            .record_shutdown_drain_gap(u64::from(dropped_count), &reason);
    }

    #[napi]
    pub fn invalidate_execution_context(&self, req_json: String) -> Result<String> {
        let req: state_stream_contracts::InvalidateExecutionContextRequest =
            serde_json::from_str(&req_json).map_err(|e| {
                Error::from_reason(format!("invalid InvalidateExecutionContextRequest: {e}"))
            })?;
        let out = self.core.invalidate_execution_context(req);
        serde_json::to_string(&out)
            .map_err(|e| Error::from_reason(format!("serialize InvalidateExecutionContextResult: {e}")))
    }

    #[napi]
    pub fn get_force_refresh_edge_ids(&self) -> Result<String> {
        let snap = self.core.get_force_refresh_edge_ids();
        serde_json::to_string(&snap)
            .map_err(|e| Error::from_reason(format!("serialize ForceRefreshSnapshot: {e}")))
    }

    #[napi]
    pub fn commit_block_state(
        &self,
        req_json: String,
        joint_session: Option<&JointGraphSession>,
    ) -> Result<String> {
        let payload: hot_pipeline::CommitBlockStatePayload = serde_json::from_str(&req_json)
            .map_err(|e| Error::from_reason(format!("invalid CommitBlockStatePayload: {e}")))?;
        let out = self
            .core
            .commit_block_state_with_graph(
                payload.contract,
                payload.graph,
                joint_session.map(JointGraphSession::inner_arc),
            )
            .map_err(Error::from_reason)?;
        serde_json::to_string(&out)
            .map_err(|e| Error::from_reason(format!("serialize CommitBlockStateResult: {e}")))
    }

    #[napi]
    pub fn swap_joint_session(
        &self,
        req_json: String,
        joint_session: &JointGraphSession,
    ) -> Result<bool> {
        let req: state_stream_contracts::SwapJointSessionRequest = serde_json::from_str(&req_json)
            .map_err(|e| Error::from_reason(format!("invalid SwapJointSessionRequest: {e}")))?;
        self.core
            .swap_joint_session(req, joint_session.inner_arc())
            .map_err(Error::from_reason)?;
        Ok(true)
    }

    #[napi]
    pub fn register_compiled_templates(&self, templates_json: String) -> Result<u32> {
        let templates: Vec<hot_pipeline::CompiledCycleTemplateEntry> =
            serde_json::from_str(&templates_json).map_err(|e| {
                Error::from_reason(format!("invalid CompiledCycleTemplateEntry[]: {e}"))
            })?;
        Ok(self.core.register_compiled_templates(templates) as u32)
    }

    #[napi]
    pub fn register_prop_amm_r2_probes_json(&self, probes_json: String) -> Result<u32> {
        let probes: Vec<state_stream_contracts::PropAmmR2ProbeSpec> =
            serde_json::from_str(&probes_json).map_err(|e| {
                Error::from_reason(format!("invalid PropAmmR2ProbeSpec[]: {e}"))
            })?;
        Ok(self.core.register_prop_amm_r2_probes(probes) as u32)
    }

    #[napi]
    pub fn register_base_single_leg_probes(&self, probes_json: String) -> Result<u32> {
        let probes: Vec<state_stream_contracts::PropAmmR2ProbeSpec> =
            serde_json::from_str(&probes_json).map_err(|e| {
                Error::from_reason(format!("invalid base single-leg PropAmmR2ProbeSpec[]: {e}"))
            })?;
        Ok(self.core.register_base_single_leg_probes(probes) as u32)
    }

    #[napi]
    pub fn lookup_compiled_template_json(&self, key_json: String) -> Result<String> {
        let query: hot_pipeline::TemplateLookupQuery = serde_json::from_str(&key_json)
            .map_err(|e| Error::from_reason(format!("invalid TemplateLookupQuery: {e}")))?;
        let res = self.core.lookup_compiled_template(&query);
        serde_json::to_string(&res)
            .map_err(|e| Error::from_reason(format!("serialize TemplateLookupResult: {e}")))
    }

    #[napi]
    pub fn validate_quote_dependencies(&self, req_json: String) -> Result<String> {
        let req: state_stream_contracts::QuoteDependencyCheckRequest =
            serde_json::from_str(&req_json).map_err(|e| {
                Error::from_reason(format!("invalid QuoteDependencyCheckRequest: {e}"))
            })?;
        let res = self.core.validate_quote_dependencies(&req);
        serde_json::to_string(&res)
            .map_err(|e| Error::from_reason(format!("serialize QuoteDependencyCheckResult: {e}")))
    }

    #[napi]
    pub fn record_submitted_snapshot(&self, req_json: String) -> Result<bool> {
        let req: state_stream_contracts::RecordSubmittedSnapshotRequest =
            serde_json::from_str(&req_json).map_err(|e| {
                Error::from_reason(format!("invalid RecordSubmittedSnapshotRequest: {e}"))
            })?;
        self.core
            .record_submitted_snapshot(req)
            .map_err(Error::from_reason)
    }

    #[napi]
    pub fn restore_or_clear_active_submitted(&self, req_json: String) -> Result<bool> {
        let req: state_stream_contracts::RestoreActiveSubmittedRequest =
            serde_json::from_str(&req_json).map_err(|e| {
                Error::from_reason(format!("invalid RestoreActiveSubmittedRequest: {e}"))
            })?;
        self.core
            .restore_or_clear_active_submitted(req)
            .map_err(Error::from_reason)
    }

    #[napi]
    pub fn record_frame_disposition(&self, req_json: String) -> Result<bool> {
        let req: ws_stream::RecordFrameDispositionRequest = serde_json::from_str(&req_json)
            .map_err(|e| Error::from_reason(format!("invalid RecordFrameDispositionRequest: {e}")))?;
        self.core
            .record_frame_disposition(req)
            .map_err(Error::from_reason)
    }

    #[napi]
    pub fn clear_active_submitted_bundle(
        &self,
        stream_name_or_json: String,
        target_block: Option<f64>,
        cancel_gen: Option<u32>,
        reason: Option<String>,
    ) -> Result<bool> {
        let trimmed = stream_name_or_json.trim();
        let req = if trimmed.starts_with('{') {
            serde_json::from_str::<ws_stream::ClearActiveSubmittedBundleRequest>(trimmed)
                .map_err(|e| {
                    Error::from_reason(format!("invalid ClearActiveSubmittedBundleRequest: {e}"))
                })?
        } else {
            ws_stream::ClearActiveSubmittedBundleRequest {
                stream_name: trimmed.to_string(),
                target_block: target_block.filter(|v| v.is_finite() && *v > 0.0).map(|v| v as u64),
                cancel_gen,
                reason,
            }
        };
        Ok(self.core.clear_active_submitted_bundle(req))
    }

    #[napi]
    pub fn get_fresh_block_prop_amm_overlays(&self, query_json: String) -> Result<String> {
        let req: ws_stream::FreshOverlayQueryRequest = serde_json::from_str(&query_json)
            .map_err(|e| Error::from_reason(format!("invalid FreshOverlayQueryRequest: {e}")))?;
        let out = self
            .core
            .get_fresh_block_prop_amm_overlays(&req)
            .map_err(Error::from_reason)?;
        serde_json::to_string(&out)
            .map_err(|e| Error::from_reason(format!("serialize FreshOverlayOut[]: {e}")))
    }

    #[napi]
    pub fn resolve_prop_amm_venue_keys_for_edges(
        &self,
        stream_name: String,
        edge_ids: Vec<String>,
    ) -> Vec<String> {
        self.core
            .resolve_prop_amm_venue_keys_for_edges(&stream_name, &edge_ids)
    }

    #[napi]
    pub fn clear_prop_amm_overlay(&self, stream_name: Option<String>) -> bool {
        self.core.clear_prop_amm_overlay(stream_name.as_deref())
    }

    #[napi]
    pub fn commit_stream_overlay(&self, payload_json: String) -> Result<bool> {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct QuoteWire {
            edge_id: String,
            amount_in: String,
            amount_out: String,
        }
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct OverlayWire {
            stream_name: String,
            #[serde(default = "default_one_u64")]
            connection_epoch: u64,
            snapshot_seq: u64,
            head_number: u64,
            head_hash: String,
            target_block: u64,
            #[serde(default)]
            target_slot: Option<u64>,
            graph_generation: u64,
            #[serde(default = "default_fee_recipient")]
            fee_recipient: exec_facts::FeeRecipientSpec,
            #[serde(default)]
            has_trusted_metadata: bool,
            state_diff_digest: String,
            #[serde(default)]
            merged_state_diff: std::collections::BTreeMap<String, std::collections::BTreeMap<String, String>>,
            #[serde(default)]
            quotes: Vec<QuoteWire>,
            #[serde(default)]
            disabled_edge_ids: Vec<String>,
            published_at_ms: u64,
            earliest_expires_at_ms: u64,
            #[serde(default)]
            venue_expires_at_ms: std::collections::BTreeMap<String, u64>,
            #[serde(default)]
            venue_keys_by_edge_id: std::collections::BTreeMap<String, Vec<String>>,
            #[serde(default)]
            execution_epoch: Option<u64>,
            #[serde(default)]
            pinned_venue_versions: std::collections::BTreeMap<String, u64>,
            #[serde(default)]
            shared_state_versions: std::collections::BTreeMap<String, u64>,
        }
        fn default_one_u64() -> u64 { 1 }
        fn default_fee_recipient() -> exec_facts::FeeRecipientSpec {
            exec_facts::FeeRecipientSpec::DefaultCoinbase
        }
        let wire: OverlayWire = serde_json::from_str(&payload_json)
            .map_err(|e| Error::from_reason(format!("invalid commitStreamOverlay payload: {e}")))?;
        let head_hash = state_stream_codec::parse_word_bytes(&wire.head_hash)
            .map(alloy_primitives::B256::from)
            .ok_or_else(|| Error::from_reason("invalid headHash in commitStreamOverlay"))?;
        let state_diff_digest = state_stream_codec::parse_word_bytes(&wire.state_diff_digest)
            .map(alloy_primitives::B256::from)
            .ok_or_else(|| Error::from_reason("invalid stateDiffDigest in commitStreamOverlay"))?;
        let mut accounts = std::collections::BTreeMap::new();
        for (a, slots) in &wire.merged_state_diff {
            if let Some(ab) = state_stream_codec::parse_address_bytes(a) {
                let mut ov = exec_facts::StateDiffAccountOverride::default();
                for (sk, sv) in slots {
                    if let (Some(kb), Some(vb)) = (
                        state_stream_codec::parse_word_bytes(sk),
                        state_stream_codec::parse_word_bytes(sv),
                    ) {
                        ov.slots.insert(alloy_primitives::B256::from(kb), alloy_primitives::B256::from(vb));
                    }
                }
                accounts.insert(alloy_primitives::Address::from(ab), ov);
            }
        }
        let quotes: Vec<exec_facts::PropAmmOverlayQuote> = wire
            .quotes
            .into_iter()
            .filter_map(|q| {
                Some(exec_facts::PropAmmOverlayQuote {
                    edge_id: q.edge_id,
                    amount_in: alloy_primitives::U256::from_str_radix(q.amount_in.trim(), 10).ok()?,
                    amount_out: alloy_primitives::U256::from_str_radix(q.amount_out.trim(), 10).ok()?,
                })
            })
            .collect();
        let venue_keys_by_edge_id = wire
            .venue_keys_by_edge_id
            .into_iter()
            .map(|(k, vs)| (k, vs.into_iter().collect()))
            .collect();
        let active_venue_count = wire.venue_expires_at_ms.len().max(1);
        let shared_state_versions = wire
            .shared_state_versions
            .into_iter()
            .filter_map(|(a, v)| {
                state_stream_codec::parse_address_bytes(&a)
                    .map(|ab| (alloy_primitives::Address::from(ab), v))
            })
            .collect();
        let execution_epoch = wire
            .execution_epoch
            .unwrap_or_else(|| self.core.current_execution_epoch());
        let outcome = self.core.hot_engine().overlay_store().publish_overlay(
            exec_facts::PropAmmPublishInput {
                resp_ok: true,
                overlay: exec_facts::PropAmmPublishedOverlay {
                    stream_name: wire.stream_name,
                    connection_epoch: wire.connection_epoch,
                    snapshot_seq: wire.snapshot_seq,
                    head_number: wire.head_number,
                    head_hash,
                    target_block: wire.target_block,
                    target_slot: wire.target_slot,
                    graph_generation: wire.graph_generation,
                    execution_epoch,
                    fee_recipient: wire.fee_recipient,
                    has_trusted_metadata: wire.has_trusted_metadata,
                    state_diff_digest,
                    merged_state_diff: exec_facts::CanonicalStateDiff { accounts },
                    quotes,
                    disabled_edge_ids: wire.disabled_edge_ids.into_iter().collect(),
                    published_at_ms: wire.published_at_ms,
                    earliest_expires_at_ms: wire.earliest_expires_at_ms,
                    venue_expires_at_ms: wire.venue_expires_at_ms,
                    venue_input_digests: std::collections::BTreeMap::new(),
                    venue_keys_by_edge_id,
                    pinned_venue_versions: wire.pinned_venue_versions,
                    shared_state_versions,
                    active_venue_count,
                },
            },
        );
        Ok(matches!(outcome, exec_facts::PublishOverlayOutcome::Published { .. }))
    }

    #[napi]
    pub fn get_journal_metrics(&self) -> Result<String> {
        let m = self.core.get_journal_metrics();
        serde_json::to_string(&m)
            .map_err(|e| Error::from_reason(format!("serialize JournalMetricsOut: {e}")))
    }

    #[napi]
    pub fn get_connection_flags(&self) -> Result<String> {
        let flags = self.core.get_connection_flags();
        serde_json::to_string(&flags)
            .map_err(|e| Error::from_reason(format!("serialize ConnectionFlagsOut: {e}")))
    }

    #[napi]
    pub fn runtime_stats(&self, _options_json: Option<String>) -> Result<String> {
        let stats = self.core.runtime_stats();
        serde_json::to_string(&stats)
            .map_err(|e| Error::from_reason(format!("serialize RuntimeStatsOut: {e}")))
    }

    #[napi]
    pub fn ingest_frame_payload(
        &self,
        stream_name: String,
        raw_json: String,
        received_at_ms: f64,
    ) -> Result<String> {
        let out = self
            .core
            .ingest_raw_frame_payload(&stream_name, &raw_json, f64_to_u64_clamped(received_at_ms))
            .map_err(Error::from_reason)?;
        serde_json::to_string(&out)
            .map_err(|e| Error::from_reason(format!("serialize IngestPayloadOutcome: {e}")))
    }

    #[napi]
    pub fn notify_stream_connectivity(
        &self,
        stream_name: String,
        connected: bool,
        reason: Option<String>,
        now_ms: Option<f64>,
    ) -> Result<String> {
        let status = self
            .core
            .notify_stream_connectivity(
                &stream_name,
                connected,
                reason.as_deref(),
                now_ms.map(f64_to_u64_clamped),
            )
            .map_err(Error::from_reason)?;
        serde_json::to_string(&status)
            .map_err(|e| Error::from_reason(format!("serialize StreamConnectionStatus: {e}")))
    }

    #[napi]
    pub fn replay_frames_from_journal(&self, req_json: String) -> Result<String> {
        let req: ws_stream::ReplayJournalRequest = serde_json::from_str(&req_json)
            .map_err(|e| Error::from_reason(format!("invalid ReplayJournalRequest: {e}")))?;
        let res = self
            .core
            .replay_journal_events(&req)
            .map_err(Error::from_reason)?;
        serde_json::to_string(&res)
            .map_err(|e| Error::from_reason(format!("serialize ReplayJournalResult: {e}")))
    }

    #[napi]
    pub fn replay_block_frames_bin(&self, payload: Buffer) -> Result<String> {
        let res = self
            .core
            .replay_block_frames_bin_on_core(payload.as_ref())
            .map_err(Error::from_reason)?;
        serde_json::to_string(&res)
            .map_err(|e| Error::from_reason(format!("serialize ReplayJournalResult: {e}")))
    }

    #[napi]
    pub fn evaluate_frame_sync_for_parity(&self, req_json: String) -> Result<String> {
        #[derive(serde::Serialize)]
        #[serde(rename_all = "camelCase")]
        struct ParityEvalOut<'a> {
            ok: bool,
            lifecycle_outcome: &'a str,
            eval_outcome: &'a str,
            reason: Option<&'a str>,
            target_block: u64,
            parent_block: Option<u64>,
            parent_block_hash: Option<&'a str>,
            eval_ms: f64,
            eval_started_at_ms: u64,
            probed_edges_count: u32,
            overlay_candidates_count: u32,
            timings_ms: &'a state_stream_contracts::FrameStageTimingsMs,
            recording_facts: &'a state_stream_journal::core::RecordedEvaluationFacts,
            profit_or_rfq_handoff: Option<&'a state_stream_contracts::ProfitOrRfqHandoffEvent>,
            cold_compile: Option<&'a state_stream_contracts::ColdCompileEvent>,
            live_candidate_log_line: Option<&'a str>,
            convergence_cache_eligible: bool,
        }
        let req: ws_stream::SyncParityFrameRequest = serde_json::from_str(&req_json)
            .map_err(|e| Error::from_reason(format!("invalid SyncParityFrameRequest: {e}")))?;
        let out = self
            .core
            .evaluate_frame_sync_for_parity(&req)
            .map_err(Error::from_reason)?;
        let resp = ParityEvalOut {
            ok: out.ok,
            lifecycle_outcome: &out.lifecycle_outcome,
            eval_outcome: &out.eval_outcome,
            reason: out.reason.as_deref(),
            target_block: out.target_block,
            parent_block: out.parent_block,
            parent_block_hash: out.parent_block_hash.as_deref(),
            eval_ms: out.eval_ms,
            eval_started_at_ms: out.eval_started_at_ms,
            probed_edges_count: out.probed_edges_count,
            overlay_candidates_count: out.overlay_candidates_count,
            timings_ms: &out.timings_ms,
            recording_facts: &out.recording_facts,
            profit_or_rfq_handoff: out.profit_or_rfq_handoff.as_ref(),
            cold_compile: out.cold_compile.as_ref(),
            live_candidate_log_line: out.live_candidate_log_line.as_deref(),
            convergence_cache_eligible: out.convergence_cache_eligible,
        };
        let mut buf = Vec::with_capacity(16 * 1024);
        serde_json::to_writer(&mut buf, &resp)
            .map_err(|e| Error::from_reason(format!("serialize parity eval output: {e}")))?;
        String::from_utf8(buf)
            .map_err(|e| Error::from_reason(format!("utf8 parity eval output: {e}")))
    }

    #[napi]
    pub fn read_profit_balance_json(&self, req_json: String) -> Result<Option<String>> {
        let req: hot_pipeline::ReadProfitBalanceRequest = serde_json::from_str(&req_json)
            .map_err(|e| Error::from_reason(format!("invalid ReadProfitBalanceRequest: {e}")))?;
        let bal = self
            .core
            .read_profit_balance(&req)
            .map_err(Error::from_reason)?;
        Ok(bal.map(|u| u.to_string()))
    }
}

#[cfg(all(test, feature = "napi"))]
mod tests {
    use super::*;

    fn bigint(value: u64) -> BigInt {
        BigInt {
            sign_bit: false,
            words: vec![value],
        }
    }

    fn quote(id: &str, from: &str, to: &str, amount_out: u64) -> DfsQuote {
        DfsQuote {
            id: id.into(),
            instance: id.into(),
            token_in: from.into(),
            token_out: to.into(),
            num: bigint(amount_out),
            den: bigint(100),
            value: Some(QuoteValue {
                num: bigint(1),
                den: bigint(1),
            }),
        }
    }

    fn input(traversal: &str) -> EnumerationInput {
        EnumerationInput {
            quotes: vec![
                quote("sell", "f", "a", 200),
                quote("49", "a", "f", 49),
                quote("50", "a", "f", 50),
                quote("51", "a", "f", 51),
                quote("60", "a", "f", 60),
            ],
            signals: ["49", "50", "51", "60"]
                .iter()
                .map(|buy| DirectedPriceSignal {
                    token: "f".into(),
                    buy: (*buy).into(),
                    sell: "sell".into(),
                    num: bigint(120),
                    den: bigint(100),
                })
                .collect(),
            funding: vec!["f".into(), "a".into()],
            min_spread_bps: 0.0,
            max_hops: 2.0,
            allow_repeated_pools: true,
            prefix_pruning_enabled: false,
            max_prefix_drawdown_bps: 1_000.0,
            deadline_at_ms: f64::INFINITY,
            traversal: traversal.into(),
            threads: 1,
            memory_limit_bytes: 512.0 * 1024.0 * 1024.0,
            allow_repeated_tokens: None,
            hop_tokens_per_step: None,
        }
    }

    #[test]
    fn sorted_join_and_funding_callback_order_match_for_both_traversals() {
        for traversal in ["dfs", "layered"] {
            let mut cycles = Vec::new();
            let stats = enumerate_inner(input(traversal), |path, n, d| {
                assert!(n > d);
                cycles.push(path.to_vec());
                Ok(())
            })
            .unwrap();
            assert_eq!(cycles, vec![vec![0, 3], vec![3, 0], vec![0, 4], vec![4, 0]]);
            assert_eq!(stats.joins, 2.0);
            assert_eq!(stats.join_skipped_before_conflicts, 2.0);
            assert_eq!(stats.closed, 4.0);
            assert_eq!(stats.phase, "complete");
            assert!(!stats.deadline_hit);
        }
    }

    #[test]
    fn zero_drawdown_keeps_exactly_one_and_rejects_below_one() {
        for traversal in ["dfs", "layered"] {
            for (numerator, expected) in [(100, 4.0), (99, 0.0)] {
                let mut input = input(traversal);
                input.prefix_pruning_enabled = true;
                input.max_prefix_drawdown_bps = 0.0;
                input.quotes[0].value = Some(QuoteValue {
                    num: bigint(numerator),
                    den: bigint(100),
                });
                let stats = enumerate_inner(input, |_, _, _| Ok(())).unwrap();
                assert_eq!(stats.closed, expected);
                assert_eq!(
                    stats.prefix_pruned_forward,
                    if numerator == 100 { 0.0 } else { 1.0 }
                );
            }
        }
    }

    #[test]
    fn bigint_admission_does_not_round_away_positive_spread() {
        let huge = BigUint::from(10u32).pow(100);
        assert!(above_spread(
            &(&huge + 1u32),
            &huge,
            &BigUint::from(10_000u32)
        ));
        assert!(!above_spread(&huge, &huge, &BigUint::from(10_000u32)));
        assert_eq!(
            positive(
                &BigInt {
                    sign_bit: false,
                    words: huge.to_u64_digits()
                },
                "invalid"
            )
            .unwrap(),
            huge
        );
    }

    #[test]
    fn reference_reduction_preserves_ratio_and_raw_callback_products() {
        let common = BigUint::from(10u32).pow(100);
        let reduced = Rate {
            n: &common * 99u32,
            d: &common * 100u32,
        }
        .reduced();
        assert_eq!(reduced.n, BigUint::from(99u32));
        assert_eq!(reduced.d, BigUint::from(100u32));
        for traversal in ["dfs", "layered"] {
            let mut input = input(traversal);
            input.prefix_pruning_enabled = true;
            input.max_prefix_drawdown_bps = 0.0;
            for quote in &mut input.quotes {
                let n = positive(&quote.num, "invalid").unwrap() * &common;
                let d = positive(&quote.den, "invalid").unwrap() * &common;
                quote.num = BigInt {
                    sign_bit: false,
                    words: n.to_u64_digits(),
                };
                quote.den = BigInt {
                    sign_bit: false,
                    words: d.to_u64_digits(),
                };
                quote.value = Some(QuoteValue {
                    num: BigInt {
                        sign_bit: false,
                        words: common.to_u64_digits(),
                    },
                    den: BigInt {
                        sign_bit: false,
                        words: common.to_u64_digits(),
                    },
                });
            }
            let mut cycles = Vec::new();
            let stats = enumerate_inner(input, |path, n, d| {
                let buy = if path.contains(&3) { 51u32 } else { 60u32 };
                assert_eq!(*n, &common * &common * 200u32 * buy);
                assert_eq!(*d, &common * &common * 10_000u32);
                cycles.push(path.to_vec());
                Ok(())
            })
            .unwrap();
            assert_eq!(cycles, vec![vec![0, 3], vec![3, 0], vec![0, 4], vec![4, 0]]);
            assert_eq!(stats.joins, 2.0);
            assert_eq!(stats.prefix_pruned_total, 0.0);
        }
    }

    #[test]
    fn expired_input_stays_in_prepare_without_callbacks() {
        let mut input = input("dfs");
        input.deadline_at_ms = 0.0;
        let stats =
            enumerate_inner(input, |_, _, _| panic!("expired input emitted a cycle")).unwrap();
        assert!(stats.deadline_hit);
        assert_eq!(stats.phase, "prepare");
        assert_eq!(stats.expanded, 0.0);
    }

    #[test]
    fn callback_failure_stops_enumeration() {
        let mut calls = 0;
        let result = enumerate_inner(input("dfs"), |_, _, _| {
            calls += 1;
            Err(Error::from_reason("callback failure"))
        });
        assert_eq!(calls, 1);
        assert!(result.is_err());
    }

    fn parallel_input(traversal: &str, threads: u32) -> EnumerationInput {
        let mut value = input(traversal);
        value.threads = threads;
        value.quotes = vec![quote("sell", "f", "a", 200)];
        value.signals.clear();
        for index in 0..64 {
            let id = format!("buy-{index}");
            value.quotes.push(quote(&id, "a", "f", 51 + index % 17));
            value.signals.push(DirectedPriceSignal {
                token: "f".into(),
                buy: id,
                sell: "sell".into(),
                num: bigint(120),
                den: bigint(100),
            });
        }
        for index in 0..64 {
            value.signals.push(DirectedPriceSignal {
                token: "a".into(),
                buy: "sell".into(),
                sell: format!("buy-{index}"),
                num: bigint(120),
                den: bigint(100),
            });
        }
        value
    }

    #[test]
    fn ordered_parallel_results_and_all_complete_stats_match_serial() {
        for traversal in ["dfs", "layered"] {
            let mut expected = Vec::new();
            let expected_stats = enumerate_inner(parallel_input(traversal, 1), |path, n, d| {
                expected.push((path.to_vec(), n.clone(), d.clone()));
                Ok(())
            })
            .unwrap();
            for threads in [2, 4, 8] {
                let mut actual = Vec::new();
                let stats = enumerate_inner(parallel_input(traversal, threads), |path, n, d| {
                    actual.push((path.to_vec(), n.clone(), d.clone()));
                    Ok(())
                })
                .unwrap();
                assert_eq!(actual, expected);
                assert_eq!(stats, expected_stats);
                assert_eq!(stats.completed_signal_tokens, 2.0);
            }
        }
    }

    #[test]
    fn scratch_pressure_is_an_error_before_callbacks_for_every_backend_width() {
        for traversal in ["dfs", "layered"] {
            for threads in [1, 2, 4] {
                let mut input = parallel_input(traversal, threads);
                input.memory_limit_bytes = 1024.0 * 1024.0;
                let mut calls = 0;
                let error = enumerate_inner(input, |_, _, _| {
                    calls += 1;
                    Ok(())
                })
                .unwrap_err();
                assert_eq!(error.reason, SCRATCH_ERROR);
                assert_eq!(calls, 0);
            }
        }
    }

    #[test]
    fn callback_failure_cancels_backpressured_workers_and_allows_a_fresh_call() {
        for threads in [2, 4, 8] {
            let mut calls = 0;
            let error = enumerate_inner(parallel_input("dfs", threads), |_, _, _| {
                calls += 1;
                Err(Error::from_reason("original callback failure"))
            })
            .unwrap_err();
            assert_eq!(error.reason, "original callback failure");
            assert_eq!(calls, 1);
            let stats = enumerate_inner(parallel_input("dfs", threads), |_, _, _| Ok(())).unwrap();
            assert_eq!(stats.phase, "complete");
        }
    }

    #[test]
    fn parallel_callback_time_is_in_the_shared_deadline() {
        for threads in [2, 4] {
            let mut input = parallel_input("dfs", threads);
            input.deadline_at_ms = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_millis() as f64
                + 1000.0;
            let mut calls = 0;
            let stats = enumerate_inner(input, |_, _, _| {
                calls += 1;
                thread::sleep(Duration::from_millis(1100));
                Ok(())
            })
            .unwrap();
            assert_eq!(calls, 1);
            assert!(stats.deadline_hit);
            assert_eq!(stats.phase, "interrupted");
            assert_eq!(stats.completed_signal_tokens, 0.0);
        }
    }
}
