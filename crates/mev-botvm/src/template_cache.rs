//! R-27 Single-Flight 6-Dimensional `CycleTemplateCache`, strict 16B/32B/minReturn patcher,
//! and `BULK_POOL` chunked background prewarm (`prewarm_active_legs_background`, R-26/R-27).

#![forbid(unsafe_code)]

use crate::encoder::{checked_uint256_add_one, hex_to_bytes, uint128_to_bytes, uint256_to_bytes};
use alloy_primitives::{Address, U256};
use mev_contracts::RuntimeClock;
use num_bigint::{BigInt, BigUint, Sign};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Duration;

fn lock_unpoisoned<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

fn normalize_key_lower(s: &str) -> String {
    s.trim().to_ascii_lowercase()
}

pub fn canonical_cycle_route_key(edge_ids: &[String]) -> String {
    edge_ids.join(">")
}

/// Strict unsigned `U256` parser (decimal or `0x`/`0X`-hex).
pub fn parse_u256_strict(raw: &str) -> Option<U256> {
    let s = raw.trim();
    if s.is_empty() || s.starts_with('-') {
        return None;
    }
    if let Some(hex_body) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        if hex_body.is_empty() || !hex_body.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        U256::from_str_radix(hex_body, 16).ok()
    } else {
        if !s.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        U256::from_str_radix(s, 10).ok()
    }
}

/// Strict unsigned `BigUint` parser (decimal or `0x`/`0X`-hex).
pub fn parse_biguint_strict(raw: &str) -> Option<BigUint> {
    let s = raw.trim();
    if s.is_empty() || s.starts_with('-') {
        return None;
    }
    if let Some(hex_body) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        if hex_body.is_empty() || !hex_body.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        BigUint::parse_bytes(hex_body.as_bytes(), 16)
    } else {
        if !s.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        BigUint::parse_bytes(s.as_bytes(), 10)
    }
}

fn parse_address_strict(raw: &str) -> Option<Address> {
    let bytes = hex_to_bytes(raw.trim()).ok()?;
    if bytes.len() != 20 {
        return None;
    }
    Some(Address::from_slice(&bytes))
}

/// Strict 3-type BotVM cycle template byte patcher (`P0-03`, `B01-B04`):
/// - `amount_offsets_16`: 16-byte BE `uint128` (strictly rejects `amount_in > u128::MAX`);
/// - `amount_offsets_32`: 32-byte BE `uint256`;
/// - `min_return_offsets_32`: 32-byte BE `min_return_override.unwrap_or(amount_in + 1)`
///   (strictly rejects `U256::MAX + 1` overflow).
///
/// Fail-closed: rejects empty templates, zero patch sites, any out-of-bounds offset,
/// integer overflow in `off + width`, or any overlapping patch range across all 3 lists.
pub fn patch_cycle_template_bytes(
    template_bytes: &[u8],
    amount_in: U256,
    amount_offsets_16: &[usize],
    amount_offsets_32: &[usize],
    min_return_offsets_32: &[usize],
    min_return_override: Option<U256>,
) -> Option<Vec<u8>> {
    let total = amount_offsets_16.len() + amount_offsets_32.len() + min_return_offsets_32.len();
    if template_bytes.is_empty() || total == 0 {
        return None;
    }
    if !amount_offsets_16.is_empty() && amount_in > U256::from(u128::MAX) {
        return None;
    }
    let min_return = if min_return_offsets_32.is_empty() {
        None
    } else {
        Some(match min_return_override {
            Some(v) => v,
            None => amount_in.checked_add(U256::from(1u64))?,
        })
    };
    let len = template_bytes.len();
    let mut intervals = Vec::with_capacity(total);
    for (offs, width) in [
        (amount_offsets_16, 16usize),
        (amount_offsets_32, 32usize),
        (min_return_offsets_32, 32usize),
    ] {
        for &off in offs {
            let end = off.checked_add(width)?;
            if end > len {
                return None;
            }
            intervals.push((off, end));
        }
    }
    intervals.sort_unstable();
    if intervals.windows(2).any(|w| w[0].1 > w[1].0) {
        return None;
    }

    let mut out = template_bytes.to_vec();
    let amt_be32 = amount_in.to_be_bytes::<32>();
    for &off in amount_offsets_16 {
        out[off..off + 16].copy_from_slice(&amt_be32[16..32]);
    }
    for &off in amount_offsets_32 {
        out[off..off + 32].copy_from_slice(&amt_be32);
    }
    if let Some(mr) = min_return {
        let mr_be32 = mr.to_be_bytes::<32>();
        for &off in min_return_offsets_32 {
            out[off..off + 32].copy_from_slice(&mr_be32);
        }
    }
    Some(out)
}

/// Single unified checked patch entry point (`P0-12`, `P0-13`).
///
/// Enforces EVERY width and funding-cap invariant before touching template bytes:
/// - `0 < amount_in <= max_amount_in` (concrete `chosen0` funding + route + width cap)
/// - `0 <= amount_in <= U256::MAX` (never silently truncates `2^256` or `2^256 + 1`)
/// - `amount_in <= u128::MAX` whenever any 16-byte patch offset is present
/// - checked `amount_in + 1 <= U256::MAX` whenever any 32-byte `minReturn` offset is present
///   (or `0 <= min_return_override <= U256::MAX` when overridden)
/// - non-empty template, at least one patch site, in-bounds & non-overlapping offsets.
pub fn patch_cycle_template_bytes_checked(
    template_bytes: &[u8],
    amount_in: &BigInt,
    max_amount_in: &BigInt,
    amount_offsets_16: &[usize],
    amount_offsets_32: &[usize],
    min_return_offsets_32: &[usize],
    min_return_override: Option<&BigInt>,
) -> Result<Vec<u8>, String> {
    if amount_in.sign() != Sign::Plus {
        return Err(format!("amount_in must be positive: {amount_in}"));
    }
    if max_amount_in.sign() != Sign::Plus {
        return Err(format!("max_amount_in must be positive: {max_amount_in}"));
    }
    let amt_be = uint256_to_bytes(amount_in)?;
    let max_be = uint256_to_bytes(max_amount_in)?;
    let amt_u256 = U256::from_be_bytes(amt_be);
    let max_u256 = U256::from_be_bytes(max_be);
    if amt_u256 > max_u256 {
        return Err(format!(
            "amount_in {amount_in} exceeds template max_amount_in {max_amount_in}"
        ));
    }
    if !amount_offsets_16.is_empty() {
        let _ = uint128_to_bytes(amount_in)
            .map_err(|_| format!("amount_in {amount_in} exceeds uint128 patch width"))?;
    }
    let min_ret_u256 = match min_return_override {
        Some(mr) => Some(U256::from_be_bytes(uint256_to_bytes(mr)?)),
        None => {
            if !min_return_offsets_32.is_empty() {
                let _ = checked_uint256_add_one(amount_in)?;
            }
            None
        }
    };
    patch_cycle_template_bytes(
        template_bytes,
        amt_u256,
        amount_offsets_16,
        amount_offsets_32,
        min_return_offsets_32,
        min_ret_u256,
    )
    .ok_or_else(|| "invalid_or_overlapping_template_patch_offsets".to_string())
}

/// Unified template cacheability accumulator shared across BOTH main cycle legs AND
/// non-WETH profit-conversion tail legs (`P1-02`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TemplateLegCacheability {
    pub has_dynamic_signed: bool,
    pub has_rate_fallback: bool,
    pub leaves_standing_position: bool,
}

impl TemplateLegCacheability {
    /// Observes static descriptor flags AND compiled leg dynamic flags for a single leg
    /// (called identically for main cycle legs and profit-conversion tail legs).
    pub fn observe_leg(
        &mut self,
        static_is_dynamic_rfq: bool,
        static_leaves_standing_position: bool,
        compiled_is_dynamic_signed: bool,
        compiled_used_rate_fallback: bool,
    ) {
        if static_is_dynamic_rfq || compiled_is_dynamic_signed {
            self.has_dynamic_signed = true;
        }
        if compiled_used_rate_fallback {
            self.has_rate_fallback = true;
        }
        if static_leaves_standing_position {
            self.leaves_standing_position = true;
        }
    }

    /// Returns `None` iff all observed legs are statically cacheable, or the canonical
    /// fallback reason explaining why this route must not enter `CycleTemplateCache`.
    pub const fn non_cacheable_reason(&self) -> Option<&'static str> {
        if self.has_dynamic_signed {
            Some("dynamic_signed_payload")
        } else if self.has_rate_fallback {
            Some("credit_runtime_rate_dependent")
        } else if self.leaves_standing_position {
            Some("standing_position_non_cacheable")
        } else {
            None
        }
    }

    #[inline]
    pub const fn is_cacheable(&self) -> bool {
        self.non_cacheable_reason().is_none()
    }
}

/// Strict 6-dimensional invalidation key for `CycleTemplateCache` (R-27):
/// 1. `route_key`
/// 2. `funding_source` (+ `funding_id` + `action_adapter_id`)
/// 3. `execution_adapter`
/// 4. `leg_versions`
/// 5. `block_identity` + `compiler_authority_epoch`
/// 6. `max_amount_in_dec`
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CycleTemplateKey {
    pub funding_source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub funding_id: Option<String>,
    pub action_adapter_id: String,
    pub execution_adapter: String,
    pub route_key: String,
    pub leg_versions: Vec<String>,
    pub block_identity: String,
    pub max_amount_in_dec: String,
    #[serde(default)]
    pub compiler_authority_epoch: u64,
}

impl CycleTemplateKey {
    pub fn normalized(mut self) -> Result<Self, String> {
        self.funding_source = normalize_key_lower(&self.funding_source);
        self.funding_id = self
            .funding_id
            .map(|s| normalize_key_lower(&s))
            .filter(|s| !s.is_empty());
        self.action_adapter_id = normalize_key_lower(&self.action_adapter_id);
        self.execution_adapter = normalize_key_lower(&self.execution_adapter);
        self.route_key = self.route_key.trim().to_string();
        self.block_identity = normalize_key_lower(&self.block_identity);
        self.max_amount_in_dec = parse_u256_strict(&self.max_amount_in_dec)
            .ok_or_else(|| "invalid template key maxAmountInDec".to_string())?
            .to_string();
        if self.funding_source.is_empty()
            || self.execution_adapter.is_empty()
            || self.route_key.is_empty()
            || self.block_identity.is_empty()
        {
            return Err("incomplete 6D CycleTemplateKey".to_string());
        }
        Ok(self)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledCycleTemplateEntry {
    pub template_bytes_hex: String,
    pub profit_token: String,
    pub flash_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tail_conversion_edge_id: Option<String>,
    pub rotated_edge_ids: Vec<String>,
    #[serde(default)]
    pub amount_offsets_16: Vec<u32>,
    #[serde(default)]
    pub amount_offsets: Vec<u32>,
    #[serde(default)]
    pub min_return_offsets: Vec<u32>,
    pub max_amount_in: String,
    pub max_flash_amount: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_flash_amount_weth: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profit_to_weth_num: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profit_to_weth_den: Option<String>,
    pub funding_source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub funding_id: Option<String>,
    pub action_adapter_id: String,
    pub execution_adapter: String,
    pub leg_versions: Vec<String>,
    pub block_identity: String,
    #[serde(default)]
    pub compiler_authority_epoch: u64,
    #[serde(default)]
    pub leaves_standing_position: bool,
    #[serde(default)]
    pub dynamic_signed_or_unsupported: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cacheable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pre_balance_slot: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CachedCycleTemplate {
    pub key: CycleTemplateKey,
    pub template_bytes: Vec<u8>,
    pub profit_token: Address,
    pub flash_token: Address,
    pub tail_conversion_edge_id: Option<String>,
    pub rotated_edge_ids: Vec<String>,
    pub amount_offsets_16: Vec<u32>,
    pub amount_offsets_32: Vec<u32>,
    pub min_return_offsets_32: Vec<u32>,
    pub max_amount_in: U256,
    pub max_flash_amount: U256,
    pub max_flash_amount_weth: Option<U256>,
    pub profit_to_weth_num: Option<BigUint>,
    pub profit_to_weth_den: Option<BigUint>,
    pub pre_balance_slot: Option<U256>,
    pub leg_version_pairs: Vec<(String, String)>,
}

impl CachedCycleTemplate {
    pub fn patch_for_amount(
        &self,
        amount_in: U256,
        min_return_override: Option<U256>,
    ) -> Option<Vec<u8>> {
        if amount_in.is_zero() || amount_in > self.max_amount_in {
            return None;
        }
        let amt_bi = BigInt::from_bytes_be(Sign::Plus, &amount_in.to_be_bytes::<32>());
        let max_bi = BigInt::from_bytes_be(Sign::Plus, &self.max_amount_in.to_be_bytes::<32>());
        let min_ret_bi =
            min_return_override.map(|v| BigInt::from_bytes_be(Sign::Plus, &v.to_be_bytes::<32>()));
        let o16: Vec<usize> = self.amount_offsets_16.iter().map(|&x| x as usize).collect();
        let o32: Vec<usize> = self.amount_offsets_32.iter().map(|&x| x as usize).collect();
        let m32: Vec<usize> = self
            .min_return_offsets_32
            .iter()
            .map(|&x| x as usize)
            .collect();
        patch_cycle_template_bytes_checked(
            &self.template_bytes,
            &amt_bi,
            &max_bi,
            &o16,
            &o32,
            &m32,
            min_ret_bi.as_ref(),
        )
        .ok()
    }

    /// Returns `true` when this template carries a valid WETH-comparable profit valuation
    /// (either `profit_token == weth_address`, or both `profit_to_weth_num` and
    /// `profit_to_weth_den` are present and strictly positive) (`P1-03`).
    pub fn has_valid_profit_valuation(&self, weth_address: Address) -> bool {
        if self.profit_token == weth_address {
            return true;
        }
        matches!(
            (&self.profit_to_weth_num, &self.profit_to_weth_den),
            (Some(n), Some(d)) if n.bits() > 0 && d.bits() > 0
        )
    }
}

/// Alias for canonical [`mev_contracts::TokenMarkRate`] (`D8`).
pub type TokenValuationRatio = mev_contracts::TokenMarkRate;

#[derive(Debug, Clone, Copy)]
pub struct TemplateLookupFilter<'a> {
    pub edge_ids: &'a [String],
    pub execution_adapter: &'a str,
    pub funding_source: Option<&'a str>,
    pub funding_id: Option<&'a str>,
    pub action_adapter_id: Option<&'a str>,
    pub block_identity: Option<&'a str>,
    pub compiler_authority_epoch: u64,
    pub active_leg_versions: &'a BTreeMap<String, String>,
    pub disabled_edge_ids: &'a BTreeSet<String>,
    pub expected_max_amount_in: Option<U256>,
    pub requested_amount_in: Option<U256>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ColdWaitOutcomeKind {
    Hit,
    CompiledLeader,
    CoalescedPeer,
    NotCacheable,
    Expired,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SingleFlightOutcome {
    pub kind: ColdWaitOutcomeKind,
    pub template: Option<CachedCycleTemplate>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone)]
enum InFlightOutcome {
    Compiled(Box<CachedCycleTemplate>),
    NotCacheable(String),
    Failed(String),
}

struct InFlightSlot {
    state: Mutex<Option<InFlightOutcome>>,
    cv: Condvar,
}

struct CycleTemplateCacheInner {
    max_entries: usize,
    by_key: HashMap<CycleTemplateKey, CachedCycleTemplate>,
    keys_by_route: HashMap<String, Vec<CycleTemplateKey>>,
    lru_order: VecDeque<CycleTemplateKey>,
    in_flight: HashMap<CycleTemplateKey, Arc<InFlightSlot>>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CycleTemplateCacheStats {
    pub entries: usize,
    pub hits: u64,
    pub misses: u64,
    pub evictions: u64,
    pub single_flight_leaders: u64,
    pub single_flight_coalesced: u64,
}

/// Thread-safe R-27 Single-Flight 6D `CycleTemplateCache`.
///
/// Guarantees:
/// - Dynamic signed / RFQ / standing-position routes NEVER enter the static cache;
/// - Any mutation in the 6D key (authority epoch, leg version, funding source, adapter,
///   block identity, disabled tail/route edge) immediately invalidates stale entries;
/// - Under N concurrent cold requests for the same key (e.g. 25 hot threads on block
///   cutover), ONLY 1 leader compiles while all peers coalesce via `Condvar` without
///   stampeding `HOT_POOL`.
pub struct CycleTemplateCache {
    inner: Mutex<CycleTemplateCacheInner>,
    hits: AtomicU64,
    misses: AtomicU64,
    evictions: AtomicU64,
    single_flight_leaders: AtomicU64,
    single_flight_coalesced: AtomicU64,
}

impl CycleTemplateCache {
    pub fn new(max_entries: usize) -> Self {
        let cap = max_entries.max(16);
        Self {
            inner: Mutex::new(CycleTemplateCacheInner {
                max_entries: cap,
                by_key: HashMap::with_capacity(cap.min(1024)),
                keys_by_route: HashMap::with_capacity(cap.min(1024)),
                lru_order: VecDeque::with_capacity(cap.min(1024)),
                in_flight: HashMap::new(),
            }),
            hits: AtomicU64::new(0),
            misses: AtomicU64::new(0),
            evictions: AtomicU64::new(0),
            single_flight_leaders: AtomicU64::new(0),
            single_flight_coalesced: AtomicU64::new(0),
        }
    }

    pub fn validate_entry(
        entry: &CompiledCycleTemplateEntry,
    ) -> Result<CachedCycleTemplate, String> {
        if entry.cacheable == Some(false) {
            return Err("non_cacheable_template_rejected".to_string());
        }
        let mut cacheability = TemplateLegCacheability::default();
        cacheability.observe_leg(
            entry.dynamic_signed_or_unsupported,
            entry.leaves_standing_position,
            entry.dynamic_signed_or_unsupported,
            false,
        );
        if let Some(reason) = cacheability.non_cacheable_reason() {
            return Err(match reason {
                "dynamic_signed_payload" => "dynamic_rfq_template_never_cached".to_string(),
                "standing_position_non_cacheable" => {
                    "standing_position_template_never_cached".to_string()
                }
                other => other.to_string(),
            });
        }
        if entry.rotated_edge_ids.len() < 2 {
            return Err("template_requires_at_least_2_edges".to_string());
        }
        let template_bytes = hex_to_bytes(&entry.template_bytes_hex)
            .map_err(|_| "invalid_template_bytes_hex".to_string())?;
        let o16: Vec<usize> = entry.amount_offsets_16.iter().map(|&x| x as usize).collect();
        let o32: Vec<usize> = entry.amount_offsets.iter().map(|&x| x as usize).collect();
        let m32: Vec<usize> = entry
            .min_return_offsets
            .iter()
            .map(|&x| x as usize)
            .collect();
        let profit_token =
            parse_address_strict(&entry.profit_token).ok_or("invalid_template_profit_token")?;
        let flash_token =
            parse_address_strict(&entry.flash_token).ok_or("invalid_template_flash_token")?;
        let max_amount_in = parse_u256_strict(&entry.max_amount_in)
            .filter(|v| !v.is_zero())
            .ok_or("invalid_template_max_amount_in")?;
        if !o16.is_empty() && max_amount_in > U256::from(u128::MAX) {
            return Err("template_16b_offset_exceeds_u128_max".to_string());
        }
        if !m32.is_empty() && max_amount_in == U256::MAX {
            return Err("template_min_return_overflows_u256".to_string());
        }
        let max_flash_amount = parse_u256_strict(&entry.max_flash_amount)
            .filter(|v| !v.is_zero())
            .ok_or("invalid_template_max_flash_amount")?;
        if max_amount_in > max_flash_amount {
            return Err("template_max_amount_in_exceeds_max_flash_amount".to_string());
        }
        let max_amount_bi = BigInt::from_bytes_be(Sign::Plus, &max_amount_in.to_be_bytes::<32>());
        patch_cycle_template_bytes_checked(
            &template_bytes,
            &BigInt::from(1u8),
            &max_amount_bi,
            &o16,
            &o32,
            &m32,
            None,
        )
        .map_err(|_| "invalid_or_overlapping_template_patch_offsets".to_string())?;
        let key = CycleTemplateKey {
            funding_source: entry.funding_source.clone(),
            funding_id: entry.funding_id.clone(),
            action_adapter_id: entry.action_adapter_id.clone(),
            execution_adapter: entry.execution_adapter.clone(),
            route_key: canonical_cycle_route_key(&entry.rotated_edge_ids),
            leg_versions: entry.leg_versions.clone(),
            block_identity: entry.block_identity.clone(),
            max_amount_in_dec: max_amount_in.to_string(),
            compiler_authority_epoch: entry.compiler_authority_epoch,
        }
        .normalized()?;

        let tail_opt = entry
            .tail_conversion_edge_id
            .clone()
            .filter(|s| !s.trim().is_empty());
        let expected_versions = entry.rotated_edge_ids.len() + usize::from(tail_opt.is_some());
        if entry.leg_versions.len() != expected_versions
            || entry.leg_versions.iter().any(|v| v.trim().is_empty())
        {
            return Err("incomplete_template_leg_versions".to_string());
        }
        let mut leg_version_pairs = Vec::with_capacity(expected_versions);
        for (i, eid) in entry.rotated_edge_ids.iter().enumerate() {
            leg_version_pairs.push((eid.clone(), entry.leg_versions[i].clone()));
        }
        if let Some(ref tid) = tail_opt {
            leg_version_pairs.push((
                tid.clone(),
                entry.leg_versions[entry.rotated_edge_ids.len()].clone(),
            ));
        }

        let (profit_to_weth_num, profit_to_weth_den) = match (
            entry
                .profit_to_weth_num
                .as_deref()
                .and_then(parse_biguint_strict)
                .filter(|v| v.bits() > 0),
            entry
                .profit_to_weth_den
                .as_deref()
                .and_then(parse_biguint_strict)
                .filter(|v| v.bits() > 0),
        ) {
            (Some(n), Some(d)) => (Some(n), Some(d)),
            _ => (None, None),
        };

        Ok(CachedCycleTemplate {
            key,
            template_bytes,
            profit_token,
            flash_token,
            tail_conversion_edge_id: entry
                .tail_conversion_edge_id
                .clone()
                .filter(|s| !s.trim().is_empty()),
            rotated_edge_ids: entry.rotated_edge_ids.clone(),
            amount_offsets_16: entry.amount_offsets_16.clone(),
            amount_offsets_32: entry.amount_offsets.clone(),
            min_return_offsets_32: entry.min_return_offsets.clone(),
            max_amount_in,
            max_flash_amount,
            max_flash_amount_weth: entry
                .max_flash_amount_weth
                .as_deref()
                .and_then(parse_u256_strict)
                .filter(|v| !v.is_zero()),
            profit_to_weth_num,
            profit_to_weth_den,
            pre_balance_slot: entry
                .pre_balance_slot
                .as_deref()
                .and_then(parse_u256_strict),
            leg_version_pairs,
        })
    }

    pub fn register_entry(&self, entry: &CompiledCycleTemplateEntry) -> Result<bool, String> {
        let validated = Self::validate_entry(entry)?;
        self.insert_cached(validated);
        Ok(true)
    }

    pub fn insert_cached(&self, cached: CachedCycleTemplate) {
        let mut g = lock_unpoisoned(&self.inner);
        let key = cached.key.clone();
        if let std::collections::hash_map::Entry::Occupied(mut occ) = g.by_key.entry(key.clone()) {
            occ.insert(cached);
            return;
        }
        while g.by_key.len() >= g.max_entries {
            let Some(oldest) = g.lru_order.pop_front() else {
                break;
            };
            if g.by_key.remove(&oldest).is_some() {
                if let Some(list) = g.keys_by_route.get_mut(&oldest.route_key) {
                    list.retain(|k| k != &oldest);
                    if list.is_empty() {
                        g.keys_by_route.remove(&oldest.route_key);
                    }
                }
                self.evictions.fetch_add(1, Ordering::Relaxed);
            }
        }
        g.lru_order.push_back(key.clone());
        g.keys_by_route
            .entry(key.route_key.clone())
            .or_default()
            .push(key.clone());
        g.by_key.insert(key, cached);
    }

    pub fn get(&self, key: &CycleTemplateKey) -> Option<CachedCycleTemplate> {
        let res = lock_unpoisoned(&self.inner).by_key.get(key).cloned();
        if res.is_some() {
            self.hits.fetch_add(1, Ordering::Relaxed);
        } else {
            self.misses.fetch_add(1, Ordering::Relaxed);
        }
        res
    }

    /// Strict 6-dimensional route lookup rejecting stale authority epochs, changed leg versions,
    /// mismatched funding/adapter/block identity, disabled route or tail edges, and cap overruns.
    pub fn lookup_for_route(
        &self,
        f: &TemplateLookupFilter<'_>,
    ) -> Result<CachedCycleTemplate, &'static str> {
        let route_key = canonical_cycle_route_key(f.edge_ids);
        let norm_adapter = normalize_key_lower(f.execution_adapter);
        let norm_fs = f.funding_source.map(normalize_key_lower).filter(|s| !s.is_empty());
        let norm_fid = f.funding_id.map(normalize_key_lower).filter(|s| !s.is_empty());
        let norm_aid = f.action_adapter_id.map(normalize_key_lower).filter(|s| !s.is_empty());
        let norm_bi = f.block_identity.map(normalize_key_lower).filter(|s| !s.is_empty());

        let g = lock_unpoisoned(&self.inner);
        let Some(keys) = g.keys_by_route.get(&route_key) else {
            self.misses.fetch_add(1, Ordering::Relaxed);
            return Err("cache_miss");
        };

        let mut best: Option<&CachedCycleTemplate> = None;
        let mut best_reject: (u8, &'static str) = (0, "cache_miss");
        let mut note_rej = |prio: u8, rsn: &'static str| {
            if prio >= best_reject.0 {
                best_reject = (prio, rsn);
            }
        };

        for k in keys {
            let Some(t) = g.by_key.get(k) else { continue };
            if norm_fs.as_deref().is_some_and(|fs| t.key.funding_source != fs) {
                note_rej(1, "funding_source_mismatch");
                continue;
            }
            if norm_fid
                .as_deref()
                .is_some_and(|fid| t.key.funding_id.as_deref() != Some(fid))
            {
                note_rej(1, "funding_id_mismatch");
                continue;
            }
            if norm_aid
                .as_deref()
                .is_some_and(|aid| t.key.action_adapter_id != aid)
            {
                note_rej(1, "action_adapter_mismatch");
                continue;
            }
            if !norm_adapter.is_empty() && t.key.execution_adapter != norm_adapter {
                note_rej(1, "adapter_mismatch");
                continue;
            }
            if norm_bi
                .as_deref()
                .is_some_and(|bi| t.key.block_identity != bi)
            {
                note_rej(2, "block_identity_mismatch");
                continue;
            }
            if t.key.compiler_authority_epoch != f.compiler_authority_epoch {
                note_rej(2, "compiler_authority_epoch_mismatch");
                continue;
            }
            if !t
                .leg_version_pairs
                .iter()
                .all(|(e, v)| f.active_leg_versions.get(e).is_some_and(|c| c == v))
            {
                note_rej(3, "leg_version_changed");
                continue;
            }
            if f.expected_max_amount_in
                .is_some_and(|cap| t.max_amount_in != cap)
            {
                note_rej(3, "max_amount_in_mismatch");
                continue;
            }
            if t.tail_conversion_edge_id
                .as_ref()
                .is_some_and(|tid| f.disabled_edge_ids.contains(tid))
            {
                note_rej(4, "tail_conversion_edge_disabled");
                continue;
            }
            if t.rotated_edge_ids
                .iter()
                .any(|e| f.disabled_edge_ids.contains(e))
            {
                note_rej(4, "route_edge_disabled");
                continue;
            }
            if f.requested_amount_in
                .is_some_and(|amt| amt > t.max_amount_in)
            {
                note_rej(5, "amount_exceeds_template_cap");
                continue;
            }
            if best.is_none_or(|p| t.max_amount_in > p.max_amount_in) {
                best = Some(t);
            }
        }

        if let Some(found) = best {
            self.hits.fetch_add(1, Ordering::Relaxed);
            Ok(found.clone())
        } else {
            self.misses.fetch_add(1, Ordering::Relaxed);
            Err(best_reject.1)
        }
    }

    /// Block cutover invalidation & valuation ratio refresh (`P0-01`, `P0-03`, R-27).
    pub fn on_commit_block(
        &self,
        execution_adapter: &str,
        compiler_authority_epoch: u64,
        active_leg_versions: &BTreeMap<String, String>,
        token_marks: &BTreeMap<Address, TokenValuationRatio>,
        weth_address: Address,
    ) -> usize {
        let norm_adapter = normalize_key_lower(execution_adapter);
        let mut g = lock_unpoisoned(&self.inner);
        let before = g.by_key.len();
        let mut drops = Vec::new();
        for (k, t) in &mut g.by_key {
            let valid = (norm_adapter.is_empty() || k.execution_adapter == norm_adapter)
                && k.compiler_authority_epoch == compiler_authority_epoch
                && (active_leg_versions.is_empty()
                    || t.leg_version_pairs
                        .iter()
                        .all(|(e, v)| active_leg_versions.get(e).is_some_and(|c| c == v)));
            if !valid {
                drops.push(k.clone());
                continue;
            }
            if t.profit_token != weth_address {
                if let Some(rate) = token_marks.get(&t.profit_token).filter(|r| r.is_valid()) {
                    t.profit_to_weth_num = Some(rate.num.clone());
                    t.profit_to_weth_den = Some(rate.den.clone());
                } else {
                    // P1-03: NEVER retain stale prior-block non-WETH valuation rates when a
                    // mark disappears or becomes invalid on commit!
                    t.profit_to_weth_num = None;
                    t.profit_to_weth_den = None;
                }
            }
        }
        for dk in &drops {
            g.by_key.remove(dk);
            if let Some(list) = g.keys_by_route.get_mut(&dk.route_key) {
                list.retain(|k| k != dk);
                if list.is_empty() {
                    g.keys_by_route.remove(&dk.route_key);
                }
            }
        }
        if !drops.is_empty() {
            let drop_set: HashSet<&CycleTemplateKey> = drops.iter().collect();
            g.lru_order.retain(|k| !drop_set.contains(k));
            self.evictions
                .fetch_add(drops.len() as u64, Ordering::Relaxed);
        }
        before.saturating_sub(g.by_key.len())
    }

    /// R-27 Single-Flight dedup: if `N` concurrent threads request the exact same uncached
    /// static route key (e.g. 25 hot frames on block cutover), ONLY 1 leader executes `compile_fn`,
    /// validates the result (rejecting dynamic RFQ / standing-position entries), inserts it into
    /// the cache, and wakes all waiting peers with the exact same compiled template.
    pub fn get_or_compile_single_flight<FCompile>(
        &self,
        raw_key: CycleTemplateKey,
        clock: &dyn RuntimeClock,
        wait_deadline_ms: Option<u64>,
        compile_fn: FCompile,
    ) -> Result<SingleFlightOutcome, String>
    where
        FCompile: FnOnce(&CycleTemplateKey) -> Result<Option<CompiledCycleTemplateEntry>, String>,
    {
        let key = raw_key.normalized()?;
        let (slot, is_leader) = {
            let mut g = lock_unpoisoned(&self.inner);
            if let Some(existing) = g.by_key.get(&key).cloned() {
                self.hits.fetch_add(1, Ordering::Relaxed);
                return Ok(SingleFlightOutcome {
                    kind: ColdWaitOutcomeKind::Hit,
                    template: Some(existing),
                    reason: None,
                });
            }
            self.misses.fetch_add(1, Ordering::Relaxed);
            if let Some(existing_slot) = g.in_flight.get(&key) {
                self.single_flight_coalesced
                    .fetch_add(1, Ordering::Relaxed);
                (Arc::clone(existing_slot), false)
            } else {
                let new_slot = Arc::new(InFlightSlot {
                    state: Mutex::new(None),
                    cv: Condvar::new(),
                });
                g.in_flight.insert(key.clone(), Arc::clone(&new_slot));
                self.single_flight_leaders.fetch_add(1, Ordering::Relaxed);
                (new_slot, true)
            }
        };

        if is_leader {
            struct LeaderCleanupGuard<'a> {
                cache: &'a CycleTemplateCache,
                key: &'a CycleTemplateKey,
                slot: &'a Arc<InFlightSlot>,
                completed: bool,
            }
            impl Drop for LeaderCleanupGuard<'_> {
                fn drop(&mut self) {
                    if !self.completed {
                        let mut st = lock_unpoisoned(&self.slot.state);
                        if st.is_none() {
                            *st = Some(InFlightOutcome::Failed(
                                "single_flight_leader_aborted".to_string(),
                            ));
                            self.slot.cv.notify_all();
                        }
                        drop(st);
                        lock_unpoisoned(&self.cache.inner).in_flight.remove(self.key);
                    }
                }
            }
            let mut guard = LeaderCleanupGuard {
                cache: self,
                key: &key,
                slot: &slot,
                completed: false,
            };

            let outcome = match compile_fn(&key) {
                Ok(Some(entry)) => match Self::validate_entry(&entry) {
                    Ok(validated) => {
                        if validated.key != key {
                            // Fail-closed: NEVER overwrite validated.key; reject mismatched 6D key.
                            InFlightOutcome::NotCacheable(
                                "compiled_template_key_mismatch".to_string(),
                            )
                        } else {
                            self.insert_cached(validated.clone());
                            InFlightOutcome::Compiled(Box::new(validated))
                        }
                    }
                    Err(reason) => {
                        // Fail-closed: dynamic RFQ / standing-position / non-cacheable never enters cache.
                        InFlightOutcome::NotCacheable(reason)
                    }
                },
                Ok(None) => InFlightOutcome::NotCacheable("compile_returned_none".to_string()),
                Err(e) => InFlightOutcome::Failed(e),
            };

            {
                let mut st = lock_unpoisoned(&slot.state);
                *st = Some(outcome.clone());
                slot.cv.notify_all();
            }
            lock_unpoisoned(&self.inner).in_flight.remove(&key);
            guard.completed = true;

            return match outcome {
                InFlightOutcome::Compiled(tpl) => Ok(SingleFlightOutcome {
                    kind: ColdWaitOutcomeKind::CompiledLeader,
                    template: Some(*tpl),
                    reason: None,
                }),
                InFlightOutcome::NotCacheable(reason) => Ok(SingleFlightOutcome {
                    kind: ColdWaitOutcomeKind::NotCacheable,
                    template: None,
                    reason: Some(reason),
                }),
                InFlightOutcome::Failed(e) => Err(e),
            };
        }

        // Peer path: coalesce on leader's Condvar without executing `compile_fn`!
        let mut st = lock_unpoisoned(&slot.state);
        loop {
            if let Some(ref done) = *st {
                return match done {
                    InFlightOutcome::Compiled(tpl) => Ok(SingleFlightOutcome {
                        kind: ColdWaitOutcomeKind::CoalescedPeer,
                        template: Some((**tpl).clone()),
                        reason: None,
                    }),
                    InFlightOutcome::NotCacheable(reason) => Ok(SingleFlightOutcome {
                        kind: ColdWaitOutcomeKind::NotCacheable,
                        template: None,
                        reason: Some(reason.clone()),
                    }),
                    InFlightOutcome::Failed(e) => Err(e.clone()),
                };
            }
            match wait_deadline_ms {
                None => {
                    st = slot.cv.wait(st).unwrap_or_else(|p| p.into_inner());
                }
                Some(dl_ms) => {
                    let now_ms = clock.now_unix_ms();
                    if now_ms >= dl_ms {
                        return Ok(SingleFlightOutcome {
                            kind: ColdWaitOutcomeKind::Expired,
                            template: None,
                            reason: Some("cold_compile_deadline_expired".to_string()),
                        });
                    }
                    let wait_ms = dl_ms.saturating_sub(now_ms).min(50);
                    let (next_guard, _) = slot
                        .cv
                        .wait_timeout(st, Duration::from_millis(wait_ms))
                        .unwrap_or_else(|p| p.into_inner());
                    st = next_guard;
                }
            }
        }
    }

    pub fn stats(&self) -> CycleTemplateCacheStats {
        CycleTemplateCacheStats {
            entries: lock_unpoisoned(&self.inner).by_key.len(),
            hits: self.hits.load(Ordering::Relaxed),
            misses: self.misses.load(Ordering::Relaxed),
            evictions: self.evictions.load(Ordering::Relaxed),
            single_flight_leaders: self.single_flight_leaders.load(Ordering::Relaxed),
            single_flight_coalesced: self.single_flight_coalesced.load(Ordering::Relaxed),
        }
    }

    pub fn len(&self) -> usize {
        lock_unpoisoned(&self.inner).by_key.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BackgroundPrewarmReport {
    pub requested_edges: usize,
    pub prepared_edges: usize,
    pub chunks_executed: usize,
    pub ran_on_bulk_pool: bool,
}

/// R-26 / R-27 `BULK_POOL` chunked background leg prewarm.
///
/// Dispatches exclusively onto `mev_revm::shared_bulk_pool()` in bounded chunks and yields
/// cooperatively between chunks whenever `HOT_POOL` has active hot frames (`yield_if_hot_in_flight`),
/// ensuring zero Tokio I/O blocking and zero `HOT_POOL` starvation.
pub fn prewarm_active_legs_background<FPrepare>(
    edge_ids: Vec<String>,
    chunk_size: usize,
    prepare_chunk: FPrepare,
) -> Arc<(Mutex<Option<BackgroundPrewarmReport>>, Condvar)>
where
    FPrepare: Fn(&[String]) -> usize + Send + Sync + 'static,
{
    let done = Arc::new((Mutex::new(None), Condvar::new()));
    let done_c = Arc::clone(&done);
    let effective_chunk = chunk_size.clamp(1, 64);

    mev_revm::shared_bulk_pool().spawn(move || {
        let requested_edges = edge_ids.len();
        let mut prepared_edges = 0usize;
        let mut chunks_executed = 0usize;
        for chunk in edge_ids.chunks(effective_chunk) {
            mev_revm::yield_if_hot_in_flight();
            prepared_edges += prepare_chunk(chunk);
            chunks_executed += 1;
        }
        let report = BackgroundPrewarmReport {
            requested_edges,
            prepared_edges,
            chunks_executed,
            ran_on_bulk_pool: true,
        };
        let (lock, cv) = &*done_c;
        *lock_unpoisoned(lock) = Some(report);
        cv.notify_all();
    });

    done
}
