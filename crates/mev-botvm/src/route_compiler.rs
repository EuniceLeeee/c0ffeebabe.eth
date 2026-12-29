//! Unified `P0-03` BotVM Route Compiler (`BackrunRouteCompiler`).
//! Ports `listener/src/searcher/backrun/backrun-route-compiler.ts`:
//! - `compile_cycle_template_only` (raw BotVM template bytes, 16B & 32B amount patch offsets,
//!   minReturn offsets, max valid input amount, funding source + execution adapter tag, protocol
//!   leg versions, `flash_token`, `profit_token`, exact non-WETH 6-decimal valuation ratio, tail swap)
//! - `extract_parametric_template` (2-probe XOR/neighbor diff + round-trip self-verification)
//! - `resolve_cycle_flash_rotations` (4-tier Hop-0 Native Flash-Swap & WETH-first rotation)
//! - `prewarm_active_legs` & `prewarm_active_legs_background` (`BULK_POOL`, R-26/R-27)
//! - `get_active_leg_versions`
//! - `resolve_token_to_weth_ratio`
//! - `build_prop_amm_r2_probe_specs_with_audit`.

#![forbid(unsafe_code)]

use crate::adapters::AdapterRegistry;
use crate::botvm_executor::{
    build_execute_calldata_bytes, build_raw_execute_calldata_bytes, can_use_raw_execute_calldata,
};
use crate::compiler::compile_plan;
use crate::constants::{
    ADDR_BALANCER_VAULT, ADDR_MORPHO, ADDR_WETH, WETH_LOWER, ZERO_ADDR_LOWER,
};
use crate::encoder::{
    bytes_to_hex, checked_uint256_add_one, supports_botvm_v3_fast_opcodes,
    supports_botvm_v4_dynamic_opcodes, uint128_to_bytes, uint256_to_bytes,
};
use crate::execution_policy::{CompiledExecutionLeg, ExecutionLegSession};
use crate::template_cache::{
    canonical_cycle_route_key, patch_cycle_template_bytes, patch_cycle_template_bytes_checked,
    prewarm_active_legs_background, BackgroundPrewarmReport, CompiledCycleTemplateEntry,
    CycleTemplateCache, CycleTemplateKey, SingleFlightOutcome, TemplateLegCacheability,
    TokenValuationRatio,
};
use crate::types::{ResolvedParam, ResolvedPlan, ResolvedPlanNode};
use crate::v4_dynamic_compiler::{
    is_hop0_exact_in_flash_capable_program, LegInputMode, V4CompileOptions,
};
use alloy_primitives::{U256, U512};
use indexmap::IndexMap;
use mev_contracts::{ProbeProtocol, PropAmmR2ProbeSpec, R2ProbeRegistrationAudit, RuntimeClock};
use num_bigint::{BigInt, BigUint};
use num_integer::Integer;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Condvar, Mutex, RwLock};

pub const DEFAULT_QUOTE_PROBE_WETH: u128 = 20_000_000_000_000_000; // 0.02 WETH
pub const MIN_NON_DUST_FLASH_WETH: u128 = 10_000_000_000_000_000; // 0.01 WETH
const PROBE_XOR_MASK: u128 = 0x1234_5678_9abc_def1;

fn max_u256_bi() -> BigInt {
    (BigInt::from(1u8) << 256) - 1u8
}

fn max_u128_bi() -> BigInt {
    BigInt::from(u128::MAX)
}

fn bigint_to_u256(v: &BigInt) -> Option<U256> {
    let bytes = uint256_to_bytes(v).ok()?;
    Some(U256::from_be_bytes(bytes))
}

/// Returns true iff `a` and `b` represent the exact same directed cycle (same length >= 2 and
/// equal up to cyclic rotation, preserving exact edge order and direction — `N04`).
fn is_same_directed_cycle(a: &[String], b: &[String]) -> bool {
    if a.len() < 2 || a.len() != b.len() {
        return false;
    }
    let n = a.len();
    for rot in 0..n {
        if (0..n).all(|i| a[(i + rot) % n] == b[i]) {
            return true;
        }
    }
    false
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouteEdgeDescriptor {
    pub edge_id: String,
    pub pool_address: String,
    pub token_in: String,
    pub token_out: String,
    pub instance_key: String,
    pub resources: Vec<String>,
    pub conflict_resources: Vec<String>,
    pub leaves_standing_position: bool,
    pub is_dynamic_rfq: bool,
    pub is_credit: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FundingChoice {
    pub funding_source: String,
    pub funding_id: Option<String>,
    pub action_adapter_id: String,
    pub target: String,
    pub max_borrow_amount: BigInt,
    pub conflict_resources: BTreeSet<String>,
    pub zero_fee: bool,
}

impl FundingChoice {
    pub fn morpho_default(max_borrow: BigInt) -> Self {
        Self {
            funding_source: "morpho-flash".to_string(),
            funding_id: Some("morpho-v1".to_string()),
            action_adapter_id: "morpho-flash".to_string(),
            target: format!("{ADDR_MORPHO:#x}"),
            max_borrow_amount: max_borrow,
            conflict_resources: BTreeSet::new(),
            zero_fee: true,
        }
    }

    pub fn balancer_default(max_borrow: BigInt) -> Self {
        Self {
            funding_source: "balancer-flash".to_string(),
            funding_id: Some("balancer-v2".to_string()),
            action_adapter_id: "balancer-flash".to_string(),
            target: format!("{ADDR_BALANCER_VAULT:#x}"),
            max_borrow_amount: max_borrow,
            conflict_resources: BTreeSet::new(),
            zero_fee: true,
        }
    }

    pub fn standing_unfunded(max_amount: BigInt) -> Self {
        Self {
            funding_source: "standing-balance".to_string(),
            funding_id: None,
            action_adapter_id: "runtime-amount-flow".to_string(),
            target: String::new(),
            max_borrow_amount: max_amount,
            conflict_resources: BTreeSet::new(),
            zero_fee: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CycleFlashRotationCandidate {
    pub rotated_edge_ids: Vec<String>,
    pub flash_token: String,
    pub max_flash_amount: BigInt,
    pub max_flash_amount_weth: BigInt,
    pub hop0_flash_swap_capable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractedParametricTemplate {
    pub template_bytes: Vec<u8>,
    pub template_calldata_hex: String,
    pub amount_offsets_16: Vec<u32>,
    pub amount_offsets_32: Vec<u32>,
    pub min_return_offsets_32: Vec<u32>,
    pub max_valid_amount: BigInt,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompiledCycleTemplateOnly {
    pub template_bytes: Vec<u8>,
    pub profit_token: String,
    pub flash_token: String,
    pub tail_conversion_edge_id: Option<String>,
    pub profit_to_weth_num: Option<BigUint>,
    pub profit_to_weth_den: Option<BigUint>,
    pub rotated_edge_ids: Vec<String>,
    pub amount_offsets_16: Vec<u32>,
    pub amount_offsets_32: Vec<u32>,
    pub min_return_offsets_32: Vec<u32>,
    pub max_amount_in: BigInt,
    pub max_flash_amount: BigInt,
    pub max_flash_amount_weth: Option<BigInt>,
    pub funding_source: String,
    pub funding_id: Option<String>,
    pub action_adapter_id: String,
    pub execution_adapter: String,
    pub leg_versions: Vec<String>,
    pub block_identity: String,
    pub compiler_authority_epoch: u64,
    pub leaves_standing_position: bool,
    pub dynamic_signed_or_unsupported: bool,
    pub fallback_reason: Option<String>,
}

impl CompiledCycleTemplateOnly {
    /// Checked parametric template patcher enforcing `0 < amount_in <= self.max_amount_in`,
    /// strict 16B/32B width bounds, and checked `amount_in + 1` overflow (`P0-12`, `P0-13`).
    pub fn patch_for_amount(
        &self,
        amount_in: &BigInt,
        min_return_override: Option<&BigInt>,
    ) -> Result<Vec<u8>, String> {
        if self.dynamic_signed_or_unsupported
            || self.leaves_standing_position
            || self.template_bytes.is_empty()
        {
            return Err("template is not statically patchable".to_string());
        }
        let o16: Vec<usize> = self.amount_offsets_16.iter().map(|&x| x as usize).collect();
        let o32: Vec<usize> = self.amount_offsets_32.iter().map(|&x| x as usize).collect();
        let m32: Vec<usize> = self
            .min_return_offsets_32
            .iter()
            .map(|&x| x as usize)
            .collect();
        patch_cycle_template_bytes_checked(
            &self.template_bytes,
            amount_in,
            &self.max_amount_in,
            &o16,
            &o32,
            &m32,
            min_return_override,
        )
    }

    pub fn to_cache_entry(&self) -> CompiledCycleTemplateEntry {
        CompiledCycleTemplateEntry {
            template_bytes_hex: bytes_to_hex(&self.template_bytes),
            profit_token: self.profit_token.clone(),
            flash_token: self.flash_token.clone(),
            tail_conversion_edge_id: self.tail_conversion_edge_id.clone(),
            rotated_edge_ids: self.rotated_edge_ids.clone(),
            amount_offsets_16: self.amount_offsets_16.clone(),
            amount_offsets: self.amount_offsets_32.clone(),
            min_return_offsets: self.min_return_offsets_32.clone(),
            max_amount_in: self.max_amount_in.to_string(),
            max_flash_amount: self.max_flash_amount.to_string(),
            max_flash_amount_weth: self.max_flash_amount_weth.as_ref().map(ToString::to_string),
            profit_to_weth_num: self.profit_to_weth_num.as_ref().map(ToString::to_string),
            profit_to_weth_den: self.profit_to_weth_den.as_ref().map(ToString::to_string),
            funding_source: self.funding_source.clone(),
            funding_id: self.funding_id.clone(),
            action_adapter_id: self.action_adapter_id.clone(),
            execution_adapter: self.execution_adapter.clone(),
            leg_versions: self.leg_versions.clone(),
            block_identity: self.block_identity.clone(),
            compiler_authority_epoch: self.compiler_authority_epoch,
            leaves_standing_position: self.leaves_standing_position,
            dynamic_signed_or_unsupported: self.dynamic_signed_or_unsupported,
            cacheable: Some(!self.dynamic_signed_or_unsupported && !self.leaves_standing_position),
            fallback_reason: self.fallback_reason.clone(),
            pre_balance_slot: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct CompileCycleTemplateInput {
    pub edge_ids: Vec<String>,
    pub source_block_hash: String,
    pub compiler_authority_epoch: u64,
    pub already_rotated: Option<bool>,
    pub known_max_flash_amount: Option<BigInt>,
    pub known_max_flash_amount_weth: Option<BigInt>,
    pub probe_amount_in: Option<BigInt>,
    pub probe_amount_in_weth: Option<BigInt>,
    pub amounts: Vec<BigInt>,
    pub profit_tail_edge_id: Option<String>,
}

/// Derives an in-domain 2nd probe amount `a1 != a0` for 2-probe parametric template extraction.
pub fn derive_probe_amount(
    a0: &BigInt,
    max_flash_amount: &BigInt,
    prefer_uint128_cap: bool,
) -> Option<BigInt> {
    let max_u128 = max_u128_bi();
    let max_cap = if prefer_uint128_cap && a0 <= &max_u128 && max_flash_amount > &max_u128 {
        max_u128
    } else {
        max_flash_amount.clone()
    };
    let one = BigInt::from(1u8);
    let two = BigInt::from(2u8);
    let three = BigInt::from(3u8);
    if max_cap < two {
        return None;
    }

    let xor_mask = BigInt::from(PROBE_XOR_MASK);
    let mut candidates = Vec::<BigInt>::new();
    let xored = a0 ^ &xor_mask;
    if xored >= one && xored <= max_cap && xored != *a0 {
        candidates.push(xored);
    }
    if max_cap > three {
        let bits = max_cap.bits();
        if bits > 1 {
            let low_mask = (BigInt::from(1u8) << (bits - 1)) - &one;
            let masked = a0 ^ (&xor_mask & low_mask);
            if masked >= one && masked <= max_cap && masked != *a0 {
                candidates.push(masked);
            }
        }
    }
    if max_cap != *a0 && max_cap >= one {
        candidates.push(max_cap.clone());
    }
    let flipped = a0 ^ &one;
    if flipped >= one && flipped <= max_cap && flipped != *a0 {
        candidates.push(flipped);
    }
    if *a0 != one {
        candidates.push(one);
    }
    if *a0 != two && two <= max_cap {
        candidates.push(two.clone());
    }

    for c in &candidates {
        let diff = if c > a0 { c - a0 } else { a0 - c };
        if diff >= two {
            return Some(c.clone());
        }
    }
    candidates.into_iter().next()
}

fn first_diff_index(a: &[u8], b: &[u8]) -> Option<usize> {
    a.iter().zip(b.iter()).position(|(x, y)| x != y)
}

fn slice_matches_pair(
    bytes0: &[u8],
    bytes1: &[u8],
    offset: usize,
    exp0: &[u8],
    exp1: &[u8],
) -> bool {
    let len = exp0.len();
    let Some(end) = offset.checked_add(len) else {
        return false;
    };
    if end > bytes0.len() || end > bytes1.len() {
        return false;
    }
    bytes0[offset..end] == *exp0 && bytes1[offset..end] == *exp1
}

/// Fail-closed 2-probe parametric template extractor matching `backrun-route-compiler.ts`:
/// discovers every exact 32B `amount`, 32B `minReturn = amount + 1`, and 16B `0x14 0x04` uint128
/// patch slot between `(a0, bytes0)` and `(a1, bytes1)` and self-verifies round-trip identity at
/// both probe points!
pub fn extract_parametric_template(
    a0: &BigInt,
    bytes0: &[u8],
    a1: &BigInt,
    bytes1: &[u8],
    v4_dynamic_supported: bool,
) -> Option<ExtractedParametricTemplate> {
    let zero = BigInt::from(0u8);
    let one = BigInt::from(1u8);
    let max_u256 = max_u256_bi();
    let max_u128 = max_u128_bi();

    if a0 <= &zero || a1 <= &zero || a0 == a1 {
        return None;
    }
    let min0 = a0 + &one;
    let min1 = a1 + &one;
    if min0 > max_u256 || min1 > max_u256 {
        return None;
    }
    if bytes0.len() != bytes1.len() || bytes0.len() < 16 {
        return None;
    }

    let amt0_32 = uint256_to_bytes(a0).ok()?;
    let amt1_32 = uint256_to_bytes(a1).ok()?;
    let min0_32 = uint256_to_bytes(&min0).ok()?;
    let min1_32 = uint256_to_bytes(&min1).ok()?;
    let first_diff_amt32 = first_diff_index(&amt0_32, &amt1_32)?;
    let first_diff_min32 = first_diff_index(&min0_32, &min1_32)?;

    let can_match16 = a0 <= &max_u128 && a1 <= &max_u128;
    let amt16_pair = if can_match16 {
        let b0 = uint128_to_bytes(a0).ok()?;
        let b1 = uint128_to_bytes(a1).ok()?;
        let fd = first_diff_index(&b0, &b1)?;
        Some((b0, b1, fd))
    } else {
        None
    };

    let mut amount_offsets_32 = Vec::<usize>::new();
    let mut min_return_offsets_32 = Vec::<usize>::new();
    let mut amount_offsets_16 = Vec::<usize>::new();

    let mut pos = 0usize;
    let mut last_end = 0usize;
    while pos < bytes0.len() {
        if bytes0[pos] == bytes1[pos] {
            pos += 1;
            continue;
        }
        let match_amt32 = pos.checked_sub(first_diff_amt32).filter(|&off| {
            off >= last_end && slice_matches_pair(bytes0, bytes1, off, &amt0_32, &amt1_32)
        });
        let match_min32 = pos.checked_sub(first_diff_min32).filter(|&off| {
            off >= last_end && slice_matches_pair(bytes0, bytes1, off, &min0_32, &min1_32)
        });
        let match_amt16 = amt16_pair.as_ref().and_then(|(b0, b1, fd)| {
            pos.checked_sub(*fd).filter(|&off| {
                off >= last_end
                    && off >= 2
                    && bytes0[off - 2] == 0x14
                    && bytes0[off - 1] == 0x04
                    && bytes1[off - 2] == 0x14
                    && bytes1[off - 1] == 0x04
                    && slice_matches_pair(bytes0, bytes1, off, b0, b1)
            })
        });

        let count = usize::from(match_amt32.is_some())
            + usize::from(match_min32.is_some())
            + usize::from(match_amt16.is_some());
        if count != 1 {
            return None;
        }
        if let Some(off) = match_amt32 {
            amount_offsets_32.push(off);
            last_end = off + 32;
            pos = last_end;
        } else if let Some(off) = match_min32 {
            min_return_offsets_32.push(off);
            last_end = off + 32;
            pos = last_end;
        } else if let Some(off) = match_amt16 {
            amount_offsets_16.push(off);
            last_end = off + 16;
            pos = last_end;
        }
    }

    if amount_offsets_32.is_empty()
        && min_return_offsets_32.is_empty()
        && amount_offsets_16.is_empty()
    {
        return None;
    }

    let mut template_bytes = bytes0.to_vec();
    for &off in &amount_offsets_32 {
        template_bytes[off..off + 32].fill(0);
    }
    for &off in &min_return_offsets_32 {
        template_bytes[off..off + 32].fill(0);
    }
    for &off in &amount_offsets_16 {
        template_bytes[off..off + 16].fill(0);
    }

    // Round-trip self-verification at both probe points
    let a0_u256 = bigint_to_u256(a0)?;
    let a1_u256 = bigint_to_u256(a1)?;
    let p0 = patch_cycle_template_bytes(
        &template_bytes,
        a0_u256,
        &amount_offsets_16,
        &amount_offsets_32,
        &min_return_offsets_32,
        None,
    )?;
    let p1 = patch_cycle_template_bytes(
        &template_bytes,
        a1_u256,
        &amount_offsets_16,
        &amount_offsets_32,
        &min_return_offsets_32,
        None,
    )?;
    if p0 != bytes0 || p1 != bytes1 {
        return None;
    }

    let max_valid_amount = if !amount_offsets_16.is_empty()
        || (v4_dynamic_supported && a0 <= &max_u128 && a1 <= &max_u128)
    {
        max_u128
    } else {
        max_u256 - one
    };

    Some(ExtractedParametricTemplate {
        template_calldata_hex: bytes_to_hex(&template_bytes),
        template_bytes,
        amount_offsets_16: amount_offsets_16.into_iter().map(|x| x as u32).collect(),
        amount_offsets_32: amount_offsets_32.into_iter().map(|x| x as u32).collect(),
        min_return_offsets_32: min_return_offsets_32
            .into_iter()
            .map(|x| x as u32)
            .collect(),
        max_valid_amount,
    })
}

/// Computes an exact reduced positive rational `(num, den)` such that
/// `weth_wei = raw_units * num / den` with exact integer precision (supporting 6-decimal
/// USDC/USDT, 8-decimal WBTC, 18-decimal tokens without floating-point loss!).
pub fn compute_exact_token_to_weth_ratio(
    token: &str,
    direct_ratio: Option<(BigUint, BigUint)>,
    mut value_token_in_weth: impl FnMut(&str, &BigUint) -> Option<BigUint>,
) -> Option<TokenValuationRatio> {
    let tok_low = token.to_ascii_lowercase();
    if tok_low == WETH_LOWER {
        return Some(TokenValuationRatio {
            num: BigUint::from(1u8),
            den: BigUint::from(1u8),
        });
    }
    if let Some((num, den)) = direct_ratio {
        if num.bits() > 0 && den.bits() > 0 {
            let g = num.gcd(&den);
            return Some(TokenValuationRatio {
                num: num / &g,
                den: den / g,
            });
        }
    }
    let refs: [u128; 6] = [
        1_000_000_000_000_000_000,
        1_000_000_000_000,
        100_000_000,
        1_000_000,
        1_000,
        1,
    ];
    for r in refs {
        let ref_raw = BigUint::from(r);
        if let Some(valued) = value_token_in_weth(&tok_low, &ref_raw) {
            if valued.bits() > 0 {
                let g = valued.gcd(&ref_raw);
                return Some(TokenValuationRatio {
                    num: valued / &g,
                    den: ref_raw / g,
                });
            }
        }
    }
    None
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FlowLegWire {
    token_in: String,
    token_out: String,
    program: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    input_mode: Option<String>,
}

/// Unified pure-Rust `BackrunRouteCompiler` (`P0-03` + R-27 Single-Flight `CycleTemplateCache`).
pub struct BackrunRouteCompiler {
    pub executor_address: String,
    pub owner_address: String,
    pub executor_runtime_code: Option<String>,
    pub prefer_raw_entry: bool,
    pub quote_probe_weth: BigInt,
    pub quote_tolerance_raw_units: BigInt,
    pub registry: AdapterRegistry,
    pub template_cache: Arc<CycleTemplateCache>,
    edges_by_id: BTreeMap<String, RouteEdgeDescriptor>,
    funding_by_token: BTreeMap<String, Vec<FundingChoice>>,
    valuation_ratios: RwLock<BTreeMap<String, TokenValuationRatio>>,
    leg_session: Arc<dyn ExecutionLegSession>,
    leg_version_by_edge_id: Mutex<BTreeMap<String, String>>,
    warm_allowances: BTreeSet<String>,
}

impl BackrunRouteCompiler {
    pub fn new(
        executor_address: String,
        owner_address: String,
        executor_runtime_code: Option<String>,
        prefer_raw_entry: bool,
        leg_session: Arc<dyn ExecutionLegSession>,
        template_cache: Arc<CycleTemplateCache>,
    ) -> Self {
        Self {
            executor_address,
            owner_address,
            executor_runtime_code,
            prefer_raw_entry,
            quote_probe_weth: BigInt::from(DEFAULT_QUOTE_PROBE_WETH),
            quote_tolerance_raw_units: BigInt::from(0u8),
            registry: AdapterRegistry::production_default(),
            template_cache,
            edges_by_id: BTreeMap::new(),
            funding_by_token: BTreeMap::new(),
            valuation_ratios: RwLock::new(BTreeMap::new()),
            leg_session,
            leg_version_by_edge_id: Mutex::new(BTreeMap::new()),
            warm_allowances: BTreeSet::new(),
        }
    }

    pub fn register_edge(&mut self, edge: RouteEdgeDescriptor) {
        self.edges_by_id.insert(edge.edge_id.clone(), edge);
    }

    pub fn register_funding(&mut self, token: &str, choice: FundingChoice) {
        self.funding_by_token
            .entry(token.to_ascii_lowercase())
            .or_default()
            .push(choice);
    }

    pub fn set_token_valuation_ratio(&mut self, token: &str, num: BigUint, den: BigUint) {
        self.set_token_valuation_ratio_shared(token, num, den);
    }

    pub fn set_token_valuation_ratio_shared(&self, token: &str, num: BigUint, den: BigUint) {
        if num.bits() > 0 && den.bits() > 0 {
            let g = num.gcd(&den);
            self.valuation_ratios
                .write()
                .unwrap_or_else(|p| p.into_inner())
                .insert(
                    token.to_ascii_lowercase(),
                    TokenValuationRatio {
                        num: num / &g,
                        den: den / g,
                    },
                );
        }
    }

    /// Replaces the complete token-to-WETH valuation ratio map atomically (`P1-04`).
    ///
    /// Clears all prior entries before inserting the new block/generation's valid marks so
    /// vanished marks or same-height reorg prices can NEVER survive from an earlier state.
    pub fn replace_token_valuation_ratios(&self, ratios: &[(String, BigUint, BigUint)]) {
        let mut guard = self
            .valuation_ratios
            .write()
            .unwrap_or_else(|p| p.into_inner());
        guard.clear();
        for (tok, num, den) in ratios {
            if num.bits() > 0 && den.bits() > 0 {
                let g = num.gcd(den);
                guard.insert(
                    tok.to_ascii_lowercase(),
                    TokenValuationRatio {
                        num: num / &g,
                        den: den / g,
                    },
                );
            }
        }
    }

    /// Synchronizes token-to-WETH valuation ratios by replacing the complete valuation map
    /// (delegates to [`Self::replace_token_valuation_ratios`] — NEVER leaves stale marks
    /// behind on same-height reorgs or vanished marks, `P1-04`).
    pub fn sync_token_valuation_ratios(&self, ratios: &[(String, BigUint, BigUint)]) {
        self.replace_token_valuation_ratios(ratios);
    }

    pub fn set_warm_allowances(&mut self, warm: BTreeSet<String>) {
        self.warm_allowances = warm;
    }

    pub fn v4_dynamic_supported(&self) -> bool {
        supports_botvm_v4_dynamic_opcodes(self.executor_runtime_code.as_deref())
    }

    pub fn fast_v3_supported(&self) -> bool {
        supports_botvm_v3_fast_opcodes(self.executor_runtime_code.as_deref())
    }

    pub fn execution_adapter_tag(&self) -> String {
        let tier = if self.v4_dynamic_supported() {
            "v4-dynamic"
        } else if self.fast_v3_supported() {
            "v3-fast"
        } else {
            "v2-base"
        };
        let entry = if self.prefer_raw_entry { "raw" } else { "abi" };
        format!("{tier}-{entry}")
    }

    pub fn resolve_token_to_weth_ratio(&self, token: &str) -> Option<TokenValuationRatio> {
        let tok_low = token.to_ascii_lowercase();
        let direct = self
            .valuation_ratios
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .get(&tok_low)
            .map(|r| (r.num.clone(), r.den.clone()));
        compute_exact_token_to_weth_ratio(&tok_low, direct, |_, _| None)
    }

    pub fn value_token_in_weth(&self, token: &str, raw_amount: &BigInt) -> Option<BigInt> {
        if raw_amount <= &BigInt::from(0u8) {
            return None;
        }
        let ratio = self.resolve_token_to_weth_ratio(token)?;
        let num_bi = BigInt::from(ratio.num);
        let den_bi = BigInt::from(ratio.den);
        let valued = (raw_amount * num_bi) / den_bi;
        (valued > BigInt::from(0u8)).then_some(valued)
    }

    pub fn weth_to_token_amount(&self, token: &str, weth_wei: &BigInt) -> Option<BigInt> {
        if weth_wei <= &BigInt::from(0u8) {
            return None;
        }
        let ratio = self.resolve_token_to_weth_ratio(token)?;
        let num_bi = BigInt::from(ratio.num);
        let den_bi = BigInt::from(ratio.den);
        let amt = (weth_wei * den_bi) / num_bi;
        (amt > BigInt::from(0u8)).then_some(amt)
    }

    /// Returns exact active per-edge `legVersion` tags (`<edgeId>:<variantId|default>:<progHash12>`).
    pub fn get_active_leg_versions(&self) -> BTreeMap<String, String> {
        self.leg_version_by_edge_id
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    /// Synchronous active leg prewarm (`prewarmActiveLegs`).
    pub fn prewarm_active_legs(&self, edge_ids: &[String], max_edges: usize) -> usize {
        if max_edges == 0 {
            return 0;
        }
        let mut needed = Vec::new();
        for eid in edge_ids {
            if needed.len() >= max_edges {
                break;
            }
            if !self.leg_session.is_prepared(eid) {
                needed.push(eid.clone());
            }
        }
        if needed.is_empty() {
            return 0;
        }
        self.leg_session.prepare_edges(&needed).unwrap_or(0)
    }

    /// R-26 / R-27 `BULK_POOL` chunked background prewarm (NEVER blocks Tokio I/O or `HOT_POOL`).
    pub fn prewarm_active_legs_background(
        &self,
        edge_ids: Vec<String>,
        chunk_size: usize,
    ) -> Arc<(Mutex<Option<BackgroundPrewarmReport>>, Condvar)> {
        let session = Arc::clone(&self.leg_session);
        prewarm_active_legs_background(edge_ids, chunk_size, move |chunk| {
            let needed: Vec<String> = chunk
                .iter()
                .filter(|eid| !session.is_prepared(eid))
                .cloned()
                .collect();
            if needed.is_empty() {
                return 0;
            }
            session.prepare_edges(&needed).unwrap_or(0)
        })
    }

    fn non_conflicting_funding_choices(
        &self,
        token: &str,
        amount: &BigInt,
        used_resources: &BTreeSet<String>,
    ) -> Vec<&FundingChoice> {
        let tok_low = token.to_ascii_lowercase();
        let Some(choices) = self.funding_by_token.get(&tok_low) else {
            return Vec::new();
        };
        choices
            .iter()
            .filter(|c| {
                &c.max_borrow_amount >= amount && c.conflict_resources.is_disjoint(used_resources)
            })
            .collect()
    }

    fn max_non_conflicting_borrow(
        &self,
        token: &str,
        used_resources: &BTreeSet<String>,
    ) -> BigInt {
        let tok_low = token.to_ascii_lowercase();
        let Some(choices) = self.funding_by_token.get(&tok_low) else {
            return BigInt::from(0u8);
        };
        choices
            .iter()
            .filter(|c| c.conflict_resources.is_disjoint(used_resources))
            .map(|c| c.max_borrow_amount.clone())
            .max()
            .unwrap_or_else(|| BigInt::from(0u8))
    }

    /// 4-tier Flash-First Cycle Rotation (`resolveCycleFlashRotations`).
    pub fn resolve_cycle_flash_rotations(
        &self,
        edge_ids: &[String],
        max_rotations: usize,
    ) -> Vec<CycleFlashRotationCandidate> {
        if edge_ids.len() < 2 {
            return Vec::new();
        }
        let mut edges = Vec::with_capacity(edge_ids.len());
        let mut used_resources = BTreeSet::new();
        for eid in edge_ids {
            let Some(e) = self.edges_by_id.get(eid) else {
                return Vec::new();
            };
            used_resources.insert(e.instance_key.to_ascii_lowercase());
            for r in &e.resources {
                used_resources.insert(r.to_ascii_lowercase());
            }
            edges.push(e);
        }
        for i in 0..edges.len() {
            let cur = edges[i];
            let next = edges[(i + 1) % edges.len()];
            if !cur.token_out.eq_ignore_ascii_case(&next.token_in) {
                return Vec::new();
            }
        }

        let zero = BigInt::from(0u8);
        let v4_enabled = self.v4_dynamic_supported();
        let mut candidates = Vec::new();
        let mut seen_start = BTreeSet::new();

        for i in 0..edges.len() {
            let tok = edges[i].token_in.to_ascii_lowercase();
            if !seen_start.insert(tok.clone()) {
                continue;
            }
            let mut rotated = Vec::with_capacity(edge_ids.len());
            rotated.extend_from_slice(&edge_ids[i..]);
            rotated.extend_from_slice(&edge_ids[..i]);

            let max_flash = self.max_non_conflicting_borrow(&tok, &used_resources);
            if max_flash <= zero {
                continue;
            }
            let Some(valued_weth) = self.value_token_in_weth(&tok, &max_flash) else {
                continue;
            };

            let mut hop0_flash_capable = false;
            if v4_enabled && tok != ZERO_ADDR_LOWER {
                let hop0_edge = edges[i];
                let hop0_res: BTreeSet<String> = hop0_edge
                    .resources
                    .iter()
                    .map(|r| r.to_ascii_lowercase())
                    .collect();
                let rest_reuses = rotated.iter().skip(1).any(|other_id| {
                    self.edges_by_id.get(other_id).is_some_and(|other| {
                        other
                            .instance_key
                            .eq_ignore_ascii_case(&hop0_edge.instance_key)
                            || other
                                .resources
                                .iter()
                                .any(|r| hop0_res.contains(&r.to_ascii_lowercase()))
                    })
                });
                if !rest_reuses {
                    if let Some(leg) = self.leg_session.compile_execution_leg(
                        &rotated[0],
                        &self.executor_address,
                        None,
                    ) {
                        if is_hop0_exact_in_flash_capable_program(
                            &leg.program,
                            &self.executor_address,
                            leg.input_mode,
                        ) {
                            hop0_flash_capable = true;
                        }
                    }
                }
            }

            candidates.push(CycleFlashRotationCandidate {
                rotated_edge_ids: rotated,
                flash_token: if tok == WETH_LOWER {
                    format!("{ADDR_WETH:#x}")
                } else {
                    tok
                },
                max_flash_amount: max_flash,
                max_flash_amount_weth: valued_weth,
                hop0_flash_swap_capable: hop0_flash_capable,
            });
        }

        if candidates.is_empty() {
            return Vec::new();
        }
        let min_non_dust = BigInt::from(MIN_NON_DUST_FLASH_WETH);
        let non_dust: Vec<_> = candidates
            .iter()
            .filter(|c| c.max_flash_amount_weth >= min_non_dust)
            .cloned()
            .collect();
        let mut pool = if non_dust.is_empty() {
            candidates
        } else {
            non_dust
        };

        let tier_of = |c: &CycleFlashRotationCandidate| -> u8 {
            let is_weth = c.flash_token.eq_ignore_ascii_case(WETH_LOWER);
            if v4_enabled {
                match (is_weth, c.hop0_flash_swap_capable) {
                    (true, true) => 0,
                    (true, false) => 1,
                    (false, true) => 2,
                    (false, false) => 3,
                }
            } else if is_weth {
                0
            } else {
                1
            }
        };

        pool.sort_by(|a, b| {
            tier_of(a)
                .cmp(&tier_of(b))
                .then_with(|| b.max_flash_amount_weth.cmp(&a.max_flash_amount_weth))
        });
        pool.truncate(max_rotations.max(1));
        pool
    }

    pub fn build_plan_root_for_amount(
        &self,
        flash_token: &str,
        amount_in: &BigInt,
        legs: &[CompiledExecutionLeg],
        profit_tail_leg: Option<&CompiledExecutionLeg>,
        funding: &FundingChoice,
    ) -> Result<ResolvedPlanNode, String> {
        if amount_in <= &BigInt::from(0u8) {
            return Err(format!("amount_in must be positive: {amount_in}"));
        }
        let min_return = checked_uint256_add_one(amount_in)?;
        let wire_legs: Vec<FlowLegWire> = legs
            .iter()
            .map(|l| FlowLegWire {
                token_in: l.token_in.clone(),
                token_out: l.token_out.clone(),
                program: l.program_hex.clone(),
                input_mode: l.input_mode.map(|_| "maximum".to_string()),
            })
            .collect();
        let legs_json =
            serde_json::to_string(&wire_legs).map_err(|e| format!("legs json encode: {e}"))?;

        let mut flow_params = IndexMap::new();
        flow_params.insert("legs".to_string(), ResolvedParam::String(legs_json));
        flow_params.insert(
            "minimumReturn".to_string(),
            ResolvedParam::BigInt(min_return),
        );
        if self.quote_tolerance_raw_units > BigInt::from(0u8) {
            flow_params.insert(
                "quoteToleranceRawUnits".to_string(),
                ResolvedParam::BigInt(self.quote_tolerance_raw_units.clone()),
            );
        }
        if let Some(tail) = profit_tail_leg {
            let tail_wire = vec![FlowLegWire {
                token_in: tail.token_in.clone(),
                token_out: tail.token_out.clone(),
                program: tail.program_hex.clone(),
                input_mode: tail.input_mode.map(|_| "maximum".to_string()),
            }];
            let tail_json =
                serde_json::to_string(&tail_wire).map_err(|e| format!("tail json encode: {e}"))?;
            flow_params.insert(
                "profitTailLegs".to_string(),
                ResolvedParam::String(tail_json),
            );
        }

        let flow_node = ResolvedPlanNode {
            adapter_id: "runtime-amount-flow".to_string(),
            target: self.executor_address.clone(),
            token_in: flash_token.to_string(),
            token_out: flash_token.to_string(),
            amount: amount_in.clone(),
            params: flow_params,
            children: Vec::new(),
        };

        if funding.action_adapter_id == "runtime-amount-flow" {
            return Ok(flow_node);
        }

        if funding.action_adapter_id == "morpho-flash" {
            let mut approve_params = IndexMap::new();
            approve_params.insert(
                "spender".to_string(),
                ResolvedParam::String(funding.target.clone()),
            );
            approve_params.insert(
                "minimumAllowance".to_string(),
                ResolvedParam::BigInt(amount_in.clone()),
            );
            approve_params.insert(
                "amount".to_string(),
                ResolvedParam::BigInt(max_u256_bi()),
            );
            let approve_node = ResolvedPlanNode {
                adapter_id: "erc20-approve".to_string(),
                target: flash_token.to_string(),
                token_in: flash_token.to_string(),
                token_out: flash_token.to_string(),
                amount: amount_in.clone(),
                params: approve_params,
                children: Vec::new(),
            };
            return Ok(ResolvedPlanNode {
                adapter_id: "morpho-flash".to_string(),
                target: funding.target.clone(),
                token_in: flash_token.to_string(),
                token_out: flash_token.to_string(),
                amount: amount_in.clone(),
                params: IndexMap::new(),
                children: vec![flow_node, approve_node],
            });
        }

        if funding.action_adapter_id == "balancer-flash" {
            let mut xfer_params = IndexMap::new();
            xfer_params.insert(
                "to".to_string(),
                ResolvedParam::String(funding.target.clone()),
            );
            xfer_params.insert(
                "amount".to_string(),
                ResolvedParam::BigInt(amount_in.clone()),
            );
            let xfer_node = ResolvedPlanNode {
                adapter_id: "erc20-transfer".to_string(),
                target: flash_token.to_string(),
                token_in: flash_token.to_string(),
                token_out: flash_token.to_string(),
                amount: amount_in.clone(),
                params: xfer_params,
                children: Vec::new(),
            };
            return Ok(ResolvedPlanNode {
                adapter_id: "balancer-flash".to_string(),
                target: funding.target.clone(),
                token_in: flash_token.to_string(),
                token_out: flash_token.to_string(),
                amount: amount_in.clone(),
                params: IndexMap::new(),
                children: vec![flow_node, xfer_node],
            });
        }

        Err(format!(
            "unsupported funding action adapter: {}",
            funding.action_adapter_id
        ))
    }

    pub fn compile_plan_calldata_bytes(&self, root: &ResolvedPlanNode) -> Result<Vec<u8>, String> {
        let opts = V4CompileOptions {
            executor_runtime_code: self.executor_runtime_code.as_deref(),
            warm_allowances: (!self.warm_allowances.is_empty()).then_some(&self.warm_allowances),
            force_botvm_v4: false,
        };
        let script = compile_plan(root, &self.executor_address, &self.registry, Some(&opts))?;
        if self.prefer_raw_entry && can_use_raw_execute_calldata(&script) {
            build_raw_execute_calldata_bytes(&script)
        } else {
            Ok(build_execute_calldata_bytes(&script))
        }
    }

    /// Sole authoritative `P0-03` parametric cycle template compiler (`compileCycleTemplateOnly`).
    pub fn compile_cycle_template_only(
        &self,
        input: &CompileCycleTemplateInput,
    ) -> Option<CompiledCycleTemplateOnly> {
        if input.edge_ids.len() < 2 {
            return None;
        }
        let zero = BigInt::from(0u8);
        let should_rotate = input.already_rotated == Some(false)
            || (input.already_rotated.is_none()
                && input.amounts.is_empty()
                && input
                    .known_max_flash_amount
                    .as_ref()
                    .is_none_or(|m| m <= &zero));

        let mut target_edge_ids = input.edge_ids.clone();
        let mut max_flash_amount = if !should_rotate {
            input
                .known_max_flash_amount
                .clone()
                .filter(|m| m > &zero)
                .unwrap_or_else(|| zero.clone())
        } else {
            zero.clone()
        };
        let mut max_flash_amount_weth = if max_flash_amount > zero {
            input.known_max_flash_amount_weth.clone()
        } else {
            None
        };

        if should_rotate {
            let rotations = self.resolve_cycle_flash_rotations(&input.edge_ids, 3);
            let selected = rotations.into_iter().next()?;
            target_edge_ids = selected.rotated_edge_ids;
            max_flash_amount = selected.max_flash_amount;
            max_flash_amount_weth = Some(selected.max_flash_amount_weth);
        }

        let block_identity = input.source_block_hash.to_ascii_lowercase();
        let execution_adapter = self.execution_adapter_tag();

        let mut compiled_legs = Vec::with_capacity(target_edge_ids.len());
        let mut leg_versions = Vec::with_capacity(target_edge_ids.len() + 1);
        let mut used_resources = BTreeSet::new();
        let mut cacheability = TemplateLegCacheability::default();

        for eid in &target_edge_ids {
            let desc = self.edges_by_id.get(eid)?;
            cacheability.observe_leg(desc.is_dynamic_rfq, desc.leaves_standing_position, false, false);
            let Some(leg) = self
                .leg_session
                .compile_execution_leg(eid, &self.executor_address, None)
            else {
                if cacheability.has_dynamic_signed {
                    let fallback_tok = self
                        .edges_by_id
                        .get(&target_edge_ids[0])
                        .map(|e| e.token_in.clone())
                        .unwrap_or_else(|| format!("{ADDR_WETH:#x}"));
                    return Some(CompiledCycleTemplateOnly {
                        template_bytes: Vec::new(),
                        profit_token: fallback_tok.clone(),
                        flash_token: fallback_tok,
                        tail_conversion_edge_id: None,
                        profit_to_weth_num: None,
                        profit_to_weth_den: None,
                        rotated_edge_ids: target_edge_ids,
                        amount_offsets_16: Vec::new(),
                        amount_offsets_32: Vec::new(),
                        min_return_offsets_32: Vec::new(),
                        max_amount_in: max_flash_amount.clone(),
                        max_flash_amount,
                        max_flash_amount_weth,
                        funding_source: "dynamic-fallback".to_string(),
                        funding_id: None,
                        action_adapter_id: "dynamic-fallback".to_string(),
                        execution_adapter,
                        leg_versions,
                        block_identity,
                        compiler_authority_epoch: input.compiler_authority_epoch,
                        leaves_standing_position: cacheability.leaves_standing_position,
                        dynamic_signed_or_unsupported: true,
                        fallback_reason: Some("dynamic_signed_payload".to_string()),
                    });
                }
                return None;
            };
            cacheability.observe_leg(
                desc.is_dynamic_rfq,
                desc.leaves_standing_position,
                leg.is_dynamic_signed,
                leg.used_rate_fallback,
            );
            let ver = leg.leg_version_tag(eid);
            {
                let mut map = self
                    .leg_version_by_edge_id
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                map.insert(eid.clone(), ver.clone());
            }
            leg_versions.push(ver);
            used_resources.insert(desc.instance_key.to_ascii_lowercase());
            for r in &desc.resources {
                used_resources.insert(r.to_ascii_lowercase());
            }
            compiled_legs.push(leg);
        }

        let flash_token = compiled_legs[0].token_in.clone();
        if !compiled_legs
            .last()?
            .token_out
            .eq_ignore_ascii_case(&flash_token)
        {
            return None;
        }

        if max_flash_amount <= zero {
            max_flash_amount = self.max_non_conflicting_borrow(&flash_token, &used_resources);
            max_flash_amount_weth = self.value_token_in_weth(&flash_token, &max_flash_amount);
        }
        if max_flash_amount < BigInt::from(1u8) {
            return None;
        }

        // Optional non-WETH profit tail leg — unified cacheability check (`P1-02`)
        let mut tail_leg: Option<CompiledExecutionLeg> = None;
        let mut tail_edge_id: Option<String> = None;
        if !flash_token.eq_ignore_ascii_case(WETH_LOWER) {
            if let Some(ref tid) = input.profit_tail_edge_id {
                if let Some(tdesc) = self.edges_by_id.get(tid) {
                    if tdesc.token_in.eq_ignore_ascii_case(&flash_token)
                        && tdesc.token_out.eq_ignore_ascii_case(WETH_LOWER)
                    {
                        cacheability.observe_leg(
                            tdesc.is_dynamic_rfq,
                            tdesc.leaves_standing_position,
                            false,
                            false,
                        );
                        if let Some(tleg) = self.leg_session.compile_execution_leg(
                            tid,
                            &self.executor_address,
                            None,
                        ) {
                            cacheability.observe_leg(
                                tdesc.is_dynamic_rfq,
                                tdesc.leaves_standing_position,
                                tleg.is_dynamic_signed,
                                tleg.used_rate_fallback,
                            );
                            let ver = tleg.leg_version_tag(tid);
                            {
                                let mut map = self
                                    .leg_version_by_edge_id
                                    .lock()
                                    .unwrap_or_else(|p| p.into_inner());
                                map.insert(tid.clone(), ver.clone());
                            }
                            leg_versions.push(ver);
                            used_resources.insert(tdesc.instance_key.to_ascii_lowercase());
                            for r in &tdesc.resources {
                                used_resources.insert(r.to_ascii_lowercase());
                            }
                            tail_leg = Some(tleg);
                            tail_edge_id = Some(tid.clone());
                        }
                    }
                }
            }
        }

        let valid_amounts: Vec<&BigInt> = input
            .amounts
            .iter()
            .filter(|a| *a > &zero && *a <= &max_flash_amount)
            .collect();

        let mut probe0 = valid_amounts
            .first()
            .copied()
            .cloned()
            .or_else(|| input.probe_amount_in.clone())
            .unwrap_or_else(|| zero.clone());
        if probe0 <= zero {
            if let Some(ref pw) = input.probe_amount_in_weth {
                if pw > &zero {
                    probe0 = if flash_token.eq_ignore_ascii_case(WETH_LOWER) {
                        pw.clone()
                    } else {
                        self.weth_to_token_amount(&flash_token, pw)
                            .unwrap_or_else(|| zero.clone())
                    };
                }
            }
        }
        if probe0 <= zero || probe0 > max_flash_amount {
            let def_probe = if flash_token.eq_ignore_ascii_case(WETH_LOWER) {
                self.quote_probe_weth.clone()
            } else {
                self.weth_to_token_amount(&flash_token, &self.quote_probe_weth)
                    .unwrap_or_else(|| zero.clone())
            };
            if def_probe > zero && def_probe <= max_flash_amount {
                probe0 = def_probe;
            } else {
                let max_u128 = max_u128_bi();
                let cap = if self.v4_dynamic_supported() && max_flash_amount > max_u128 {
                    max_u128
                } else {
                    max_flash_amount.clone()
                };
                probe0 = if cap > BigInt::from(2u8) {
                    cap >> 1
                } else {
                    BigInt::from(1u8)
                };
            }
        }
        if probe0 <= zero || probe0 > max_flash_amount {
            return None;
        }

        let chosen0 = self
            .non_conflicting_funding_choices(&flash_token, &probe0, &used_resources)
            .into_iter()
            .next()?;

        // P0-13: Concrete funding source cap `min(chosen0.max_borrow_amount, route_cap)`.
        let chosen0_route_cap = chosen0
            .max_borrow_amount
            .clone()
            .min(max_flash_amount.clone());

        let effective_profit_token = if tail_leg.is_some() {
            format!("{ADDR_WETH:#x}")
        } else {
            flash_token.clone()
        };
        let profit_to_weth = self.resolve_token_to_weth_ratio(&effective_profit_token);
        let funding_source = chosen0
            .funding_id
            .clone()
            .unwrap_or_else(|| chosen0.action_adapter_id.clone());

        let make_fallback = |reason: &str| CompiledCycleTemplateOnly {
            template_bytes: Vec::new(),
            profit_token: effective_profit_token.clone(),
            flash_token: flash_token.clone(),
            tail_conversion_edge_id: tail_edge_id.clone(),
            profit_to_weth_num: profit_to_weth.as_ref().map(|r| r.num.clone()),
            profit_to_weth_den: profit_to_weth.as_ref().map(|r| r.den.clone()),
            rotated_edge_ids: target_edge_ids.clone(),
            amount_offsets_16: Vec::new(),
            amount_offsets_32: Vec::new(),
            min_return_offsets_32: Vec::new(),
            max_amount_in: chosen0_route_cap.clone(),
            max_flash_amount: max_flash_amount.clone(),
            max_flash_amount_weth: max_flash_amount_weth.clone(),
            funding_source: funding_source.clone(),
            funding_id: chosen0.funding_id.clone(),
            action_adapter_id: chosen0.action_adapter_id.clone(),
            execution_adapter: execution_adapter.clone(),
            leg_versions: leg_versions.clone(),
            block_identity: block_identity.clone(),
            compiler_authority_epoch: input.compiler_authority_epoch,
            leaves_standing_position: cacheability.leaves_standing_position,
            dynamic_signed_or_unsupported: true,
            fallback_reason: Some(reason.to_string()),
        };

        if let Some(reason) = cacheability.non_cacheable_reason() {
            return Some(make_fallback(reason));
        }

        // Verify all requested amounts share the same concrete funding choice & cap
        for amt in valid_amounts.iter().skip(1) {
            let Some(c) = self
                .non_conflicting_funding_choices(&flash_token, amt, &used_resources)
                .into_iter()
                .next()
            else {
                return Some(make_fallback("funding_tier_split"));
            };
            if c.action_adapter_id != chosen0.action_adapter_id
                || c.funding_id != chosen0.funding_id
                || *amt > &chosen0_route_cap
            {
                return Some(make_fallback("funding_tier_split"));
            }
        }

        let probe1 = derive_probe_amount(&probe0, &chosen0_route_cap, self.v4_dynamic_supported())?;
        let root0 = self
            .build_plan_root_for_amount(
                &flash_token,
                &probe0,
                &compiled_legs,
                tail_leg.as_ref(),
                chosen0,
            )
            .ok()?;
        let bytes0 = self.compile_plan_calldata_bytes(&root0).ok()?;
        let root1 = self
            .build_plan_root_for_amount(
                &flash_token,
                &probe1,
                &compiled_legs,
                tail_leg.as_ref(),
                chosen0,
            )
            .ok()?;
        let bytes1 = self.compile_plan_calldata_bytes(&root1).ok()?;

        let Some(extracted) = extract_parametric_template(
            &probe0,
            &bytes0,
            &probe1,
            &bytes1,
            self.v4_dynamic_supported(),
        ) else {
            return Some(make_fallback("non_parametric_bytecode"));
        };

        // P0-13: Strictly bind template cap to `min(chosen0.max_borrow_amount, route_cap, encoding_width_cap)`.
        let effective_max_amount_in = chosen0_route_cap.min(extracted.max_valid_amount);

        Some(CompiledCycleTemplateOnly {
            template_bytes: extracted.template_bytes,
            profit_token: effective_profit_token,
            flash_token,
            tail_conversion_edge_id: tail_edge_id,
            profit_to_weth_num: profit_to_weth.as_ref().map(|r| r.num.clone()),
            profit_to_weth_den: profit_to_weth.as_ref().map(|r| r.den.clone()),
            rotated_edge_ids: target_edge_ids,
            amount_offsets_16: extracted.amount_offsets_16,
            amount_offsets_32: extracted.amount_offsets_32,
            min_return_offsets_32: extracted.min_return_offsets_32,
            max_amount_in: effective_max_amount_in,
            max_flash_amount,
            max_flash_amount_weth,
            funding_source,
            funding_id: chosen0.funding_id.clone(),
            action_adapter_id: chosen0.action_adapter_id.clone(),
            execution_adapter,
            leg_versions,
            block_identity,
            compiler_authority_epoch: input.compiler_authority_epoch,
            leaves_standing_position: false,
            dynamic_signed_or_unsupported: false,
            fallback_reason: None,
        })
    }

    /// Single-Flight cached cycle template resolution: compiles on miss once across concurrent
    /// callers via `CycleTemplateCache::get_or_compile_single_flight` (R-27).
    pub fn compile_or_get_cached_template(
        &self,
        key: CycleTemplateKey,
        input: &CompileCycleTemplateInput,
        clock: &dyn RuntimeClock,
        wait_deadline_ms: Option<u64>,
    ) -> Result<SingleFlightOutcome, String> {
        self.template_cache
            .get_or_compile_single_flight(key, clock, wait_deadline_ms, |_k| {
                Ok(self
                    .compile_cycle_template_only(input)
                    .map(|tpl| tpl.to_cache_entry()))
            })
    }

    /// Direct concrete compilation for a single cycle execution, returning the selected
    /// non-conflicting [`FundingChoice`] alongside the plan and calldata (`P0-12`, `P0-13`).
    pub fn compile_cycle_execution_with_funding(
        &self,
        edge_ids: &[String],
        amount_in: &BigInt,
        profit_tail_edge_id: Option<&str>,
    ) -> Result<(ResolvedPlan, Vec<u8>, FundingChoice), String> {
        if edge_ids.len() < 2 || amount_in <= &BigInt::from(0u8) {
            return Err("invalid cycle execution input".to_string());
        }
        let _ = checked_uint256_add_one(amount_in)?;
        let mut legs = Vec::with_capacity(edge_ids.len());
        let mut used_resources = BTreeSet::new();
        for eid in edge_ids {
            let desc = self
                .edges_by_id
                .get(eid)
                .ok_or_else(|| format!("unknown edge: {eid}"))?;
            let leg = self
                .leg_session
                .compile_execution_leg(eid, &self.executor_address, None)
                .ok_or_else(|| format!("compile leg failed: {eid}"))?;
            used_resources.insert(desc.instance_key.to_ascii_lowercase());
            for r in &desc.resources {
                used_resources.insert(r.to_ascii_lowercase());
            }
            legs.push(leg);
        }
        let flash_token = legs[0].token_in.clone();
        let tail_leg = if let Some(tid) = profit_tail_edge_id {
            if let Some(tdesc) = self.edges_by_id.get(tid) {
                if tdesc.token_in.eq_ignore_ascii_case(&flash_token)
                    && tdesc.token_out.eq_ignore_ascii_case(WETH_LOWER)
                {
                    if let Some(tleg) =
                        self.leg_session
                            .compile_execution_leg(tid, &self.executor_address, None)
                    {
                        used_resources.insert(tdesc.instance_key.to_ascii_lowercase());
                        for r in &tdesc.resources {
                            used_resources.insert(r.to_ascii_lowercase());
                        }
                        Some(tleg)
                    } else {
                        None
                    }
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            None
        };
        let chosen = self
            .non_conflicting_funding_choices(&flash_token, amount_in, &used_resources)
            .into_iter()
            .next()
            .ok_or_else(|| format!("no non-conflicting funding choice for amount {amount_in}"))?;
        let root = self.build_plan_root_for_amount(
            &flash_token,
            amount_in,
            &legs,
            tail_leg.as_ref(),
            chosen,
        )?;
        let calldata = self.compile_plan_calldata_bytes(&root)?;
        let profit_token = if tail_leg.is_some() {
            format!("{ADDR_WETH:#x}")
        } else {
            flash_token
        };
        let plan = ResolvedPlan {
            root,
            net_profit: BigInt::from(1u8),
            profit_token,
            flash_amount: amount_in.clone(),
            template_name: canonical_cycle_route_key(edge_ids),
        };
        Ok((plan, calldata, chosen.clone()))
    }

    /// Direct concrete compilation for a single cycle execution (`compileCycleExecution`).
    pub fn compile_cycle_execution(
        &self,
        edge_ids: &[String],
        amount_in: &BigInt,
        profit_tail_edge_id: Option<&str>,
    ) -> Result<(ResolvedPlan, Vec<u8>), String> {
        let (plan, calldata, _) =
            self.compile_cycle_execution_with_funding(edge_ids, amount_in, profit_tail_edge_id)?;
        Ok((plan, calldata))
    }

    /// Single unified checked compilation/patch entry point (`P0-12`, `P0-13`, `N04`).
    ///
    /// - Strictly rejects `edge_ids.len() < 2`, `amount_in <= 0`, `amount_in > U256::MAX`, and
    ///   `amount_in + 1` overflow.
    /// - `N04`: When `template` is `Some(tpl)`, strictly verifies route identity match:
    ///   `tpl.rotated_edge_ids` MUST represent the exact same directed cycle as `edge_ids` AND
    ///   `tpl.tail_conversion_edge_id` MUST match `profit_tail_edge_id`, returning
    ///   `Err("template route mismatch ...")` otherwise.
    /// - `P0-13`: Computes `effective_route_cap = min(non-zero route_cap, positive tpl.max_flash_amount)`
    ///   and enforces `amount_in <= effective_route_cap` BEFORE BOTH template patching AND
    ///   funding-source re-selection (`compile_cycle_execution_with_funding`).
    /// - When `template` is statically patchable AND `amount_in <= template.max_amount_in`
    ///   (which is bound to `min(chosen0.max_borrow_amount, route_cap, encoding_width_cap)`),
    ///   patches via `patch_cycle_template_bytes_checked` in O(1).
    /// - Otherwise (including when `amount_in` exceeds `chosen0`'s cap while staying within
    ///   `effective_route_cap`), automatically re-selects a larger non-conflicting funding source
    ///   via `compile_cycle_execution_with_funding`, or returns `Err` when no funding source
    ///   satisfies `amount_in`.
    pub fn compile_or_patch_cycle_amount(
        &self,
        template: Option<&CompiledCycleTemplateOnly>,
        edge_ids: &[String],
        amount_in: &BigInt,
        route_cap: Option<&BigInt>,
        profit_tail_edge_id: Option<&str>,
    ) -> Result<(Vec<u8>, String, Option<String>), String> {
        if edge_ids.len() < 2 {
            return Err("invalid cycle execution input: fewer than 2 edges".to_string());
        }
        let zero = BigInt::from(0u8);
        if amount_in <= &zero {
            return Err(format!("amount_in must be positive: {amount_in}"));
        }
        let _ = checked_uint256_add_one(amount_in)?;

        let req_tail = profit_tail_edge_id.filter(|s| !s.is_empty());

        // N04: Strictly verify template route identity (same directed cycle + matching profit tail)
        // before EVER patching or reusing `tpl.rotated_edge_ids`!
        if let Some(tpl) = template {
            if !is_same_directed_cycle(&tpl.rotated_edge_ids, edge_ids) {
                return Err(format!(
                    "template route mismatch: template cycle {:?} does not match requested edges {:?}",
                    tpl.rotated_edge_ids, edge_ids
                ));
            }
            let tpl_tail = tpl
                .tail_conversion_edge_id
                .as_deref()
                .filter(|s| !s.is_empty());
            if tpl_tail != req_tail {
                return Err(format!(
                    "template route mismatch: template profit_tail_edge_id {:?} does not match requested {:?}",
                    tpl_tail, req_tail
                ));
            }
        }

        // P0-13: Compute `effective_route_cap` as the tighter of positive caller `route_cap` and
        // positive `tpl.max_flash_amount`, and enforce it BEFORE BOTH patching AND funding re-selection!
        let caller_cap = route_cap.filter(|c| *c > &zero);
        let template_cap = template
            .map(|t| &t.max_flash_amount)
            .filter(|c| *c > &zero);
        let effective_route_cap = match (caller_cap, template_cap) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };
        if let Some(cap) = effective_route_cap {
            if amount_in > cap {
                return Err(format!(
                    "amount_in {amount_in} exceeds effective route cap {cap}"
                ));
            }
        }

        if let Some(tpl) = template {
            if !tpl.dynamic_signed_or_unsupported
                && !tpl.leaves_standing_position
                && !tpl.template_bytes.is_empty()
                && amount_in <= &tpl.max_amount_in
            {
                let patched = tpl.patch_for_amount(amount_in, None)?;
                return Ok((patched, tpl.funding_source.clone(), tpl.funding_id.clone()));
            }
        }
        let effective_edges: &[String] = template
            .filter(|t| t.rotated_edge_ids.len() >= 2)
            .map(|t| t.rotated_edge_ids.as_slice())
            .unwrap_or(edge_ids);
        let (_, calldata, chosen) =
            self.compile_cycle_execution_with_funding(effective_edges, amount_in, req_tail)?;
        let funding_source = chosen
            .funding_id
            .clone()
            .unwrap_or_else(|| chosen.action_adapter_id.clone());
        Ok((calldata, funding_source, chosen.funding_id))
    }

    /// Compiles a batch of input amounts for one cycle, routing EVERY amount through the
    /// unified checked entry point [`Self::compile_or_patch_cycle_amount`] (`P0-12`, `P0-13`).
    ///
    /// - NEVER calls raw low-level byte patchers on unfiltered `input.amounts`.
    /// - Amounts within `chosen0`'s template cap patch in O(1); amounts exceeding `chosen0`'s
    ///   cap automatically re-select a larger non-conflicting funding source; amounts exceeding
    ///   every non-conflicting funding source or width bound fail cleanly with `Err(...)`.
    pub fn compile_cycle_execution_batch(
        &self,
        input: &CompileCycleTemplateInput,
    ) -> Result<Vec<(BigInt, Vec<u8>)>, String> {
        if input.amounts.is_empty() {
            return Ok(Vec::new());
        }
        let zero = BigInt::from(0u8);
        let route_cap = input.known_max_flash_amount.as_ref().filter(|c| *c > &zero);
        let base_tpl = self.compile_cycle_template_only(input);
        let mut out = Vec::with_capacity(input.amounts.len());
        for amt in &input.amounts {
            let (calldata, _, _) = self.compile_or_patch_cycle_amount(
                base_tpl.as_ref(),
                &input.edge_ids,
                amt,
                route_cap,
                input.profit_tail_edge_id.as_deref(),
            )?;
            out.push((amt.clone(), calldata));
        }
        Ok(out)
    }
}

pub struct BuildPropAmmR2ProbeSpecsInput<'a> {
    pub target_edge_ids: &'a [String],
    pub standby_edge_ids: &'a BTreeSet<String>,
    pub owner_address: &'a str,
    pub gas_limit: u64,
    pub max_probes: usize,
    pub edge_slot_map: &'a BTreeMap<String, u32>,
    pub diagnostic_key_hex: Option<&'a str>,
}

pub struct CompiledQuoteProbeItem {
    pub data_hex: String,
    pub amount_in_raw: String,
    pub recorder_address: String,
    pub diagnostic_flow_hashes: Vec<String>,
}

/// Zero-silent-drop PropAMM R2 probe spec compiler (`buildPropAmmR2ProbeSpecsWithAudit`).
/// Preserves exact invariant `audit.target_edges == audit.succeeded_edges + audit.failed_edges`.
pub fn build_prop_amm_r2_probe_specs_with_audit<FEdge, FPrep, FCompile>(
    input: &BuildPropAmmR2ProbeSpecsInput<'_>,
    mut get_edge: FEdge,
    mut is_edge_prepared: FPrep,
    mut compile_probe: FCompile,
) -> (Vec<PropAmmR2ProbeSpec>, R2ProbeRegistrationAudit)
where
    FEdge: FnMut(&str) -> Option<RouteEdgeDescriptor>,
    FPrep: FnMut(&str) -> bool,
    FCompile: FnMut(&str) -> Result<Option<CompiledQuoteProbeItem>, String>,
{
    let owner_lower = input.owner_address.to_ascii_lowercase();
    let gas_limit = input.gas_limit.max(500_000);
    let max_probes = input.max_probes.max(1);
    let mut seen = BTreeSet::<String>::new();
    let mut probes = Vec::<PropAmmR2ProbeSpec>::new();
    let mut failed_reasons = Vec::<(String, String)>::new();

    for raw_id in input.target_edge_ids {
        if raw_id.is_empty() || !seen.insert(raw_id.clone()) {
            continue;
        }
        if probes.len() >= max_probes {
            failed_reasons.push((
                raw_id.clone(),
                format!("probe_cap_exceeded:{max_probes}"),
            ));
            continue;
        }
        let Some(edge) = get_edge(raw_id) else {
            failed_reasons.push((raw_id.clone(), "edge_not_in_graph".to_string()));
            continue;
        };
        if !is_edge_prepared(raw_id) {
            failed_reasons.push((raw_id.clone(), "edge_not_prepared".to_string()));
            continue;
        }
        let compiled = match compile_probe(raw_id) {
            Ok(Some(item)) => item,
            Ok(None) => {
                failed_reasons.push((raw_id.clone(), "compile_quote_probe_null".to_string()));
                continue;
            }
            Err(err) => {
                let short: String = err.chars().take(160).collect();
                failed_reasons.push((raw_id.clone(), format!("compile_quote_probe_error:{short}")));
                continue;
            }
        };
        if !compiled.data_hex.starts_with("0x") || compiled.data_hex.len() <= 2 {
            failed_reasons.push((raw_id.clone(), "encode_batch_calldata_empty".to_string()));
            continue;
        }
        let conflict_resources = if !edge.conflict_resources.is_empty() {
            edge.conflict_resources
                .iter()
                .map(|r| r.to_ascii_lowercase())
                .collect()
        } else {
            let mut v = vec![edge.instance_key.to_ascii_lowercase()];
            v.extend(edge.resources.iter().map(|r| r.to_ascii_lowercase()));
            v
        };
        probes.push(PropAmmR2ProbeSpec {
            edge_id: raw_id.clone(),
            protocol: ProbeProtocol::StartupPrefixBatchProbe,
            from: owner_lower.clone(),
            to: owner_lower.clone(),
            data_hex: compiled.data_hex,
            gas_limit,
            amount_in_raw: compiled.amount_in_raw,
            pool_address: edge.pool_address.to_ascii_lowercase(),
            instance_key: edge.instance_key.to_ascii_lowercase(),
            token_in: edge.token_in.to_ascii_lowercase(),
            token_out: edge.token_out.to_ascii_lowercase(),
            recorder_address: Some(compiled.recorder_address.to_ascii_lowercase()),
            diagnostic_key_hex: input.diagnostic_key_hex.map(ToString::to_string),
            diagnostic_flow_hashes: compiled.diagnostic_flow_hashes,
            is_standby: input.standby_edge_ids.contains(raw_id),
            slot_index: input.edge_slot_map.get(raw_id).copied(),
            conflict_resources,
        });
    }

    let audit = R2ProbeRegistrationAudit {
        target_edges: seen.len() as u32,
        succeeded_edges: probes.len() as u32,
        failed_edges: failed_reasons.len() as u32,
        failed_reasons,
    };
    (probes, audit)
}

/// Compares two profit-tail / swap quote rates `(amount_in_a, amount_out_a)` vs
/// `(amount_in_b, amount_out_b)` using exact cross-multiplied output-per-input ratios
/// (`out_a * in_b` vs `out_b * in_a` in `BigUint`, zero precision loss and zero overflow — `P1-04`).
///
/// NEVER compares raw absolute `amount_out` across differing `amount_in`s!
#[inline]
pub fn compare_quote_rate_exact(
    amount_in_a: &BigUint,
    amount_out_a: &BigUint,
    amount_in_b: &BigUint,
    amount_out_b: &BigUint,
) -> std::cmp::Ordering {
    let lhs = amount_out_a * amount_in_b;
    let rhs = amount_out_b * amount_in_a;
    lhs.cmp(&rhs)
}

/// Zero-allocation stack `U512` exact ratio comparator for `U256` quote pairs (`out_a * in_b` vs
/// `out_b * in_a` — `P1-04`). Cannot overflow because `U256::MAX * U256::MAX < U512::MAX`.
#[inline]
pub fn compare_quote_rate_u256_exact(
    amount_in_a: U256,
    amount_out_a: U256,
    amount_in_b: U256,
    amount_out_b: U256,
) -> std::cmp::Ordering {
    let lhs = U512::from(amount_out_a) * U512::from(amount_in_b);
    let rhs = U512::from(amount_out_b) * U512::from(amount_in_a);
    lhs.cmp(&rhs)
}

/// Selects the best profit-tail candidate leg `(edge_id, amount_in, amount_out)` by exact
/// normalized output-per-input ratio (`out_a * in_b` vs `out_b * in_a` in `BigUint`), ignoring
/// zero-input or zero-output quotes and breaking exact-rate ties deterministically by larger
/// quoted input size then lexicographical `edge_id` (`P1-04`).
pub fn select_best_profit_tail_edge<'a, I>(candidates: I) -> Option<&'a str>
where
    I: IntoIterator<Item = (&'a str, BigUint, BigUint)>,
{
    let zero = BigUint::from(0u8);
    let mut best: Option<(&'a str, BigUint, BigUint)> = None;
    for (eid, ai, ao) in candidates {
        if ai == zero || ao == zero {
            continue;
        }
        let is_better = match &best {
            None => true,
            Some((prev_eid, prev_ai, prev_ao)) => {
                match compare_quote_rate_exact(&ai, &ao, prev_ai, prev_ao) {
                    std::cmp::Ordering::Greater => true,
                    std::cmp::Ordering::Less => false,
                    std::cmp::Ordering::Equal => {
                        ai > *prev_ai || (ai == *prev_ai && eid < *prev_eid)
                    }
                }
            }
        };
        if is_better {
            best = Some((eid, ai, ao));
        }
    }
    best.map(|(eid, _, _)| eid)
}

/// Zero-allocation `U256`/`U512` variant of [`select_best_profit_tail_edge`] for hot-path
/// profit-tail selection (`P1-04`).
pub fn select_best_profit_tail_edge_u256<'a, I>(candidates: I) -> Option<&'a str>
where
    I: IntoIterator<Item = (&'a str, U256, U256)>,
{
    let mut best: Option<(&'a str, U256, U256)> = None;
    for (eid, ai, ao) in candidates {
        if ai.is_zero() || ao.is_zero() {
            continue;
        }
        let is_better = match best {
            None => true,
            Some((prev_eid, prev_ai, prev_ao)) => {
                match compare_quote_rate_u256_exact(ai, ao, prev_ai, prev_ao) {
                    std::cmp::Ordering::Greater => true,
                    std::cmp::Ordering::Less => false,
                    std::cmp::Ordering::Equal => {
                        ai > prev_ai || (ai == prev_ai && eid < prev_eid)
                    }
                }
            }
        };
        if is_better {
            best = Some((eid, ai, ao));
        }
    }
    best.map(|(eid, _, _)| eid)
}

/// Conservative fallback gas estimate assigned to an unmeasured (`gas_used == 0`) profit-tail
/// candidate whenever at least one valid candidate has a measured gas cost (`gas_used > 0`),
/// preventing missing gas telemetry from masquerading as "free gas" against measured low-gas
/// pools (`C13-1`).
pub const DEFAULT_UNMEASURED_TAIL_GAS_USED: u64 = 150_000;

#[inline]
fn signed_sub_u512(lhs: U512, rhs: U512) -> (bool, U512) {
    if lhs >= rhs {
        (true, lhs - rhs)
    } else {
        (false, rhs - lhs)
    }
}

#[inline]
fn cmp_signed_u512(a: (bool, U512), b: (bool, U512)) -> std::cmp::Ordering {
    match (a.0, b.0) {
        (true, false) => std::cmp::Ordering::Greater,
        (false, true) => std::cmp::Ordering::Less,
        (true, true) => a.1.cmp(&b.1),
        (false, false) => b.1.cmp(&a.1),
    }
}

#[derive(Clone, Copy)]
struct RawTailCandidate<'a> {
    eid: &'a str,
    ai: U256,
    ao: U256,
}

#[derive(Clone, Copy)]
struct NetTailCandidate<'a> {
    eid: &'a str,
    ai: U256,
    ao: U256,
    net_non_neg: bool,
    net_abs: U512,
}

#[inline]
fn cmp_raw_tail_candidate(a: RawTailCandidate<'_>, b: RawTailCandidate<'_>) -> std::cmp::Ordering {
    compare_quote_rate_u256_exact(a.ai, a.ao, b.ai, b.ao)
        .then_with(|| a.ai.cmp(&b.ai))
        .then_with(|| b.eid.cmp(a.eid))
}

#[inline]
fn cmp_net_tail_candidate(a: NetTailCandidate<'_>, b: NetTailCandidate<'_>) -> std::cmp::Ordering {
    cmp_signed_u512((a.net_non_neg, a.net_abs), (b.net_non_neg, b.net_abs))
        .then_with(|| compare_quote_rate_u256_exact(a.ai, a.ao, b.ai, b.ao))
        .then_with(|| a.ai.cmp(&b.ai))
        .then_with(|| b.eid.cmp(a.eid))
}

/// Zero-allocation pure-math `U256`/`U512` net-output-minus-gas profit-tail selector (`C13-1`).
///
/// Ranks candidate profit-tail legs `(edge_id, amount_in_raw, amount_out_weth_raw, gas_used)`
/// purely by exact integer math with zero protocol/hook filtering and zero floating-point drift:
///
/// 1. Any candidate with `amount_in_raw == 0` or `amount_out_weth_raw == 0` is ignored.
/// 2. When `ref_profit_flash_raw == 0` or `next_base_fee_wei == 0`, or when **all** valid
///    candidates have `gas_used == 0`, smoothly degrades to exact `ao / ai` comparison in `U512`,
///    tie-breaking by larger quoted `amount_in_raw` then lexicographically smallest `edge_id`
///    (matching [`select_best_profit_tail_edge_u256`]).
/// 3. Otherwise (positive `ref_profit_flash_raw`, positive `next_base_fee_wei`, and at least one
///    valid candidate with `gas_used > 0`), maximizes exact signed net WETH output in `U512`:
///    - `expected_weth_out = (U512::from(ref_profit_flash_raw) * U512::from(ao)) / U512::from(ai)`
///    - `effective_gas = if gas_used == 0 { DEFAULT_UNMEASURED_TAIL_GAS_USED } else { gas_used }`
///    - `tail_gas_cost_wei = U512::from(effective_gas) * U512::from(next_base_fee_wei)`
///    - `signed_net = expected_weth_out - tail_gas_cost_wei`
///
///    Unmeasured (`gas_used == 0`) candidates therefore receive the conservative fallback
///    [`DEFAULT_UNMEASURED_TAIL_GAS_USED`] (`150_000`) when compared against measured
///    (`gas_used > 0`) candidates so missing gas measurements cannot unfairly beat measured
///    low-gas pools as "free gas". Exact net-output ties break by higher `ao / ai` in `U512`,
///    then larger quoted `amount_in_raw`, then lexicographically smallest `edge_id` (100%
///    deterministic regardless of input iteration order, single-pass, zero heap allocation).
pub fn select_best_profit_tail_edge_net_u256<'a, I>(
    candidates: I,
    ref_profit_flash_raw: U256,
    next_base_fee_wei: u128,
) -> Option<&'a str>
where
    I: IntoIterator<Item = (&'a str, U256, U256, u64)>,
{
    let raw_only = ref_profit_flash_raw.is_zero() || next_base_fee_wei == 0;
    let ref_u512 = U512::from(ref_profit_flash_raw);
    let base_fee_u512 = U512::from(next_base_fee_wei);

    let mut best_raw: Option<RawTailCandidate<'a>> = None;
    let mut best_net: Option<NetTailCandidate<'a>> = None;
    let mut has_measured_gas = false;

    for (eid, ai, ao, gas_used) in candidates {
        if ai.is_zero() || ao.is_zero() {
            continue;
        }
        let raw_cand = RawTailCandidate { eid, ai, ao };
        if raw_only {
            if best_raw.is_none_or(|prev| {
                cmp_raw_tail_candidate(raw_cand, prev) == std::cmp::Ordering::Greater
            }) {
                best_raw = Some(raw_cand);
            }
            continue;
        }

        if gas_used > 0 {
            has_measured_gas = true;
        } else if !has_measured_gas
            && best_raw.is_none_or(|prev| {
                cmp_raw_tail_candidate(raw_cand, prev) == std::cmp::Ordering::Greater
            })
        {
            best_raw = Some(raw_cand);
        }

        let effective_gas = if gas_used == 0 {
            DEFAULT_UNMEASURED_TAIL_GAS_USED
        } else {
            gas_used
        };
        let expected_weth_out = (ref_u512 * U512::from(ao)) / U512::from(ai);
        let tail_gas_cost_wei = U512::from(effective_gas) * base_fee_u512;
        let (net_non_neg, net_abs) = signed_sub_u512(expected_weth_out, tail_gas_cost_wei);
        let net_cand = NetTailCandidate {
            eid,
            ai,
            ao,
            net_non_neg,
            net_abs,
        };
        if best_net.is_none_or(|prev| {
            cmp_net_tail_candidate(net_cand, prev) == std::cmp::Ordering::Greater
        }) {
            best_net = Some(net_cand);
        }
    }

    if !raw_only && has_measured_gas {
        best_net.map(|c| c.eid)
    } else {
        best_raw.map(|c| c.eid)
    }
}

/// Deterministic SHA-256 fingerprint of a compiled leg sequence for cache keying.
pub fn hash_runtime_legs(legs: &[CompiledExecutionLeg], profit_tail_hex: Option<&str>) -> String {
    let mut h = Sha256::new();
    for leg in legs {
        h.update(leg.token_in.as_bytes());
        h.update([0x1f]);
        h.update(leg.token_out.as_bytes());
        h.update([0x1f]);
        h.update(leg.program_hex.as_bytes());
        h.update([0x1f]);
        if leg.input_mode == Some(LegInputMode::Maximum) {
            h.update(b"maximum");
        }
        h.update([0x1e]);
    }
    if let Some(t) = profit_tail_hex {
        h.update([0x1d]);
        h.update(t.as_bytes());
    }
    hex::encode(h.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cmp::Ordering;

    struct DummyLegSession;

    impl ExecutionLegSession for DummyLegSession {
        fn executor(&self) -> &str {
            "0x0000000000000000000000000000000000000001"
        }
        fn is_prepared(&self, _edge_id: &str) -> bool {
            false
        }
        fn prepare_edges(&self, _edge_ids: &[String]) -> Result<usize, String> {
            Ok(0)
        }
        fn execution_variant_ids(&self, _edge_id: &str) -> Vec<String> {
            Vec::new()
        }
        fn compile_execution_leg(
            &self,
            _edge_id: &str,
            _executor: &str,
            _variant_id: Option<&str>,
        ) -> Option<CompiledExecutionLeg> {
            None
        }
    }

    #[test]
    fn test_p1_04_sync_token_valuation_ratios_replaces_complete_view_and_clears_vanished_marks() {
        let cache = Arc::new(CycleTemplateCache::new(16));
        let compiler = BackrunRouteCompiler::new(
            "0x0000000000000000000000000000000000000001".into(),
            "0x0000000000000000000000000000000000000002".into(),
            None,
            true,
            Arc::new(DummyLegSession),
            cache,
        );
        let tok_a = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
        let tok_b = "0xdac17f958d2ee523a2206206994597c13d831ec7";

        // Initial block marks: both tok_a and tok_b have valid marks.
        compiler.sync_token_valuation_ratios(&[
            (tok_a.into(), BigUint::from(500u64), BigUint::from(1_000_000u64)),
            (tok_b.into(), BigUint::from(400u64), BigUint::from(1_000_000u64)),
        ]);
        assert!(compiler.resolve_token_to_weth_ratio(tok_a).is_some());
        assert!(compiler.resolve_token_to_weth_ratio(tok_b).is_some());

        // Same-height reorg / next block where tok_b mark vanished and tok_a repriced:
        compiler.sync_token_valuation_ratios(&[(
            tok_a.into(),
            BigUint::from(600u64),
            BigUint::from(1_000_000u64),
        )]);
        let updated_a = compiler
            .resolve_token_to_weth_ratio(tok_a)
            .expect("tok_a mark must be updated");
        assert_eq!(updated_a.num, BigUint::from(3u64));
        assert_eq!(updated_a.den, BigUint::from(5_000u64));
        assert!(
            compiler.resolve_token_to_weth_ratio(tok_b).is_none(),
            "vanished tok_b mark MUST be cleared on full view replacement"
        );

        // Empty replacement must clear all non-WETH marks (while WETH remains 1:1).
        compiler.replace_token_valuation_ratios(&[]);
        assert!(compiler.resolve_token_to_weth_ratio(tok_a).is_none());
        assert_eq!(
            compiler.resolve_token_to_weth_ratio(WETH_LOWER),
            Some(TokenValuationRatio {
                num: BigUint::from(1u8),
                den: BigUint::from(1u8),
            })
        );
    }

    #[test]
    fn test_p1_04_profit_tail_compares_exact_normalized_ratio_across_differing_inputs() {
        // Leg A: input = 100 USDC (100e6), output = 0.05 WETH (5e16) -> 0.0005 WETH/USDC (HIGHER rate!)
        // Leg B: input = 10_000 USDC (10_000e6), output = 4.0 WETH (4e18) -> 0.0004 WETH/USDC (LOWER rate, bigger raw out!)
        let in_a_u256 = U256::from(100_000_000u64);
        let out_a_u256 = U256::from(50_000_000_000_000_000u128);
        let in_b_u256 = U256::from(10_000_000_000u64);
        let out_b_u256 = U256::from(4_000_000_000_000_000_000u128);

        assert!(
            out_b_u256 > out_a_u256,
            "test setup: raw amount_out of B is larger than A"
        );
        assert_eq!(
            compare_quote_rate_u256_exact(in_a_u256, out_a_u256, in_b_u256, out_b_u256),
            Ordering::Greater,
            "Leg A has strictly higher output-per-input ratio than Leg B"
        );
        assert_eq!(
            compare_quote_rate_exact(
                &BigUint::from(100_000_000u64),
                &BigUint::from(50_000_000_000_000_000u128),
                &BigUint::from(10_000_000_000u64),
                &BigUint::from(4_000_000_000_000_000_000u128),
            ),
            Ordering::Greater
        );

        // Both BigUint and U256/U512 selectors must choose Leg A regardless of iteration order!
        assert_eq!(
            select_best_profit_tail_edge_u256([
                ("tail_b_big_raw_worse_rate", in_b_u256, out_b_u256),
                ("tail_a_small_raw_better_rate", in_a_u256, out_a_u256),
            ]),
            Some("tail_a_small_raw_better_rate")
        );
        assert_eq!(
            select_best_profit_tail_edge([
                (
                    "tail_b_big_raw_worse_rate",
                    BigUint::from(10_000_000_000u64),
                    BigUint::from(4_000_000_000_000_000_000u128),
                ),
                (
                    "tail_a_small_raw_better_rate",
                    BigUint::from(100_000_000u64),
                    BigUint::from(50_000_000_000_000_000u128),
                ),
            ]),
            Some("tail_a_small_raw_better_rate")
        );

        // Verify extreme U256 values cannot overflow U512 cross-multiplication:
        let huge_in_a = U256::from(1u128 << 120) * U256::from(1u128 << 100);
        let huge_out_a = huge_in_a + U256::from(10u64);
        let huge_in_b = U256::from(1u128 << 120) * U256::from(1u128 << 100);
        let huge_out_b = huge_in_b + U256::from(5u64);
        assert_eq!(
            compare_quote_rate_u256_exact(huge_in_a, huge_out_a, huge_in_b, huge_out_b),
            Ordering::Greater
        );

        // Equal rate tie-break prefers larger input size (deeper liquidity quote):
        assert_eq!(
            select_best_profit_tail_edge_u256([
                ("tail_small", U256::from(100u64), U256::from(50u64)),
                ("tail_deep", U256::from(1_000u64), U256::from(500u64)),
            ]),
            Some("tail_deep")
        );
    }

    #[test]
    fn c13_profit_tail_net_output_beats_high_rate_high_gas_pool() {
        // Realistic USDC (6 decimals) -> WETH (18 decimals) quote at ~$2,500/ETH:
        // Probe input = 1,000 USDC (1_000_000_000 raw units).
        // Pool B (low gas, 80_000 gas): 0.40000 WETH per 1,000 USDC.
        // Pool A (high gas, 280_000 gas): +0.02% better raw rate = 0.40008 WETH per 1,000 USDC.
        let quote_in_1k_usdc = U256::from(1_000_000_000u64);
        let pool_a_out = U256::from(400_080_000_000_000_000u128);
        let pool_b_out = U256::from(400_000_000_000_000_000u128);
        let base_fee_1_gwei: u128 = 1_000_000_000;

        let pool_a = ("pool_a_high_rate_high_gas", quote_in_1k_usdc, pool_a_out, 280_000u64);
        let pool_b = ("pool_b_low_gas", quote_in_1k_usdc, pool_b_out, 80_000u64);

        // 1) $5 USDC profit (5_000_000 raw USDC) at 1 gwei:
        //    Pool A: expected 0.0020004 WETH - 0.00028 WETH gas = 0.0017204 WETH
        //    Pool B: expected 0.0020000 WETH - 0.00008 WETH gas = 0.0019200 WETH
        //    Pool B wins strictly regardless of input iteration order!
        let ref_profit_5_usdc = U256::from(5_000_000u64);
        assert_eq!(
            select_best_profit_tail_edge_net_u256([pool_a, pool_b], ref_profit_5_usdc, base_fee_1_gwei),
            Some("pool_b_low_gas")
        );
        assert_eq!(
            select_best_profit_tail_edge_net_u256([pool_b, pool_a], ref_profit_5_usdc, base_fee_1_gwei),
            Some("pool_b_low_gas")
        );

        // 2) Whale $50,000 USDC profit (50_000_000_000 raw USDC) at 1 gwei:
        //    +0.02% rate delta = +0.004 WETH >> 0.0002 WETH gas delta -> Pool A wins!
        let ref_profit_50k_usdc = U256::from(50_000_000_000u64);
        assert_eq!(
            select_best_profit_tail_edge_net_u256(
                [pool_a, pool_b],
                ref_profit_50k_usdc,
                base_fee_1_gwei,
            ),
            Some("pool_a_high_rate_high_gas")
        );
        assert_eq!(
            select_best_profit_tail_edge_net_u256(
                [pool_b, pool_a],
                ref_profit_50k_usdc,
                base_fee_1_gwei,
            ),
            Some("pool_a_high_rate_high_gas")
        );

        // 3) Unmeasured gas_used=0 edge must NOT unfairly beat measured 80_000-gas Pool B as
        //    "free gas": it receives DEFAULT_UNMEASURED_TAIL_GAS_USED (150_000 gas -> 0.00015 WETH
        //    at 1 gwei, net 0.0018504 WETH < Pool B net 0.0019200 WETH), even when placed first
        //    with a lexicographically smaller edge_id and +0.02% higher raw rate!
        let pool_unmeasured = ("pool_0_unmeasured", quote_in_1k_usdc, pool_a_out, 0u64);
        for perm in [
            [pool_unmeasured, pool_b, pool_a],
            [pool_b, pool_unmeasured, pool_a],
            [pool_a, pool_unmeasured, pool_b],
            [pool_a, pool_b, pool_unmeasured],
        ] {
            assert_eq!(
                select_best_profit_tail_edge_net_u256(perm, ref_profit_5_usdc, base_fee_1_gwei),
                Some("pool_b_low_gas")
            );
        }
        assert_eq!(
            select_best_profit_tail_edge_net_u256(
                [pool_unmeasured, pool_b],
                ref_profit_5_usdc,
                base_fee_1_gwei,
            ),
            Some("pool_b_low_gas")
        );
        assert_eq!(
            select_best_profit_tail_edge_net_u256(
                [pool_b, pool_unmeasured],
                ref_profit_5_usdc,
                base_fee_1_gwei,
            ),
            Some("pool_b_low_gas")
        );
    }

    #[test]
    fn c13_profit_tail_zero_gas_falls_back_to_raw_rate() {
        let base_fee_1_gwei: u128 = 1_000_000_000;
        let ref_profit_5_usdc = U256::from(5_000_000u64);

        let in_a = U256::from(100_000_000u64);
        let out_a = U256::from(50_000_000_000_000_000u128); // 0.0005 WETH/USDC (higher rate)
        let in_b = U256::from(10_000_000_000u64);
        let out_b = U256::from(4_000_000_000_000_000_000u128); // 0.0004 WETH/USDC (lower rate, larger raw out)

        let raw_expected = select_best_profit_tail_edge_u256([
            ("tail_b", in_b, out_b),
            ("tail_a", in_a, out_a),
        ]);
        assert_eq!(raw_expected, Some("tail_a"));

        // 1) All valid candidates have gas_used == 0 -> smoothly falls back to raw rate,
        //    even if an ignored zero-input/zero-output candidate carries gas_used > 0!
        let zero_gas_cands = [
            ("ignored_zero_in", U256::ZERO, out_b, 80_000u64),
            ("ignored_zero_out", in_b, U256::ZERO, 80_000u64),
            ("tail_b", in_b, out_b, 0u64),
            ("tail_a", in_a, out_a, 0u64),
        ];
        assert_eq!(
            select_best_profit_tail_edge_net_u256(
                zero_gas_cands,
                ref_profit_5_usdc,
                base_fee_1_gwei,
            ),
            raw_expected
        );

        // 2) next_base_fee_wei == 0 -> matches select_best_profit_tail_edge_u256 even with high gas!
        let mixed_gas_cands = [
            ("tail_b", in_b, out_b, 80_000u64),
            ("tail_a", in_a, out_a, 500_000u64),
        ];
        assert_eq!(
            select_best_profit_tail_edge_net_u256(mixed_gas_cands, ref_profit_5_usdc, 0),
            raw_expected
        );

        // 3) ref_profit_flash_raw == 0 -> matches select_best_profit_tail_edge_u256!
        assert_eq!(
            select_best_profit_tail_edge_net_u256(mixed_gas_cands, U256::ZERO, base_fee_1_gwei),
            raw_expected
        );

        // 4) Equal-rate fallback parity with select_best_profit_tail_edge_u256 (deeper ai then lexicographical edge_id):
        let equal_rate_raw = select_best_profit_tail_edge_u256([
            ("a_small", U256::from(100u64), U256::from(50u64)),
            ("z_deep", U256::from(1_000u64), U256::from(500u64)),
        ]);
        assert_eq!(equal_rate_raw, Some("z_deep"));
        assert_eq!(
            select_best_profit_tail_edge_net_u256(
                [
                    ("a_small", U256::from(100u64), U256::from(50u64), 0u64),
                    ("z_deep", U256::from(1_000u64), U256::from(500u64), 0u64),
                ],
                ref_profit_5_usdc,
                base_fee_1_gwei,
            ),
            equal_rate_raw
        );
        assert_eq!(
            select_best_profit_tail_edge_net_u256(
                [
                    ("tail_z", U256::from(1_000u64), U256::from(500u64), 0u64),
                    ("tail_a", U256::from(1_000u64), U256::from(500u64), 0u64),
                ],
                ref_profit_5_usdc,
                base_fee_1_gwei,
            ),
            Some("tail_a")
        );

        // 5) Empty / all-invalid returns None:
        assert_eq!(
            select_best_profit_tail_edge_net_u256(
                [
                    ("zero_in", U256::ZERO, U256::from(1u64), 80_000u64),
                    ("zero_out", U256::from(1u64), U256::ZERO, 80_000u64),
                ],
                ref_profit_5_usdc,
                base_fee_1_gwei,
            ),
            None
        );

        // 6) Negative net outputs: least-negative wins regardless of iteration order, and
        //    non-negative (including exact 0 wei) strictly beats any negative net output!
        let tiny_ref = U256::from(25_000u64); // $0.025 USDC -> expected ~10e12 wei WETH
        let neg_high_gas = (
            "pool_a_more_neg",
            U256::from(1_000_000_000u64),
            U256::from(400_080_000_000_000_000u128), // expected 10_002e9 wei - 280_000e9 = -269_998e9 wei
            280_000u64,
        );
        let neg_low_gas = (
            "pool_b_least_neg",
            U256::from(1_000_000_000u64),
            U256::from(400_000_000_000_000_000u128), // expected 10_000e9 wei - 80_000e9 = -70_000e9 wei
            80_000u64,
        );
        assert_eq!(
            select_best_profit_tail_edge_net_u256(
                [neg_high_gas, neg_low_gas],
                tiny_ref,
                base_fee_1_gwei,
            ),
            Some("pool_b_least_neg")
        );
        assert_eq!(
            select_best_profit_tail_edge_net_u256(
                [neg_low_gas, neg_high_gas],
                tiny_ref,
                base_fee_1_gwei,
            ),
            Some("pool_b_least_neg")
        );

        // Exact 0 net wei strictly beats -1 net wei:
        let exact_zero_net = (
            "pool_zero_net",
            U256::from(1_000u64),
            U256::from(80_000_000_000_000u128), // expected 80e12 - 80e12 = 0
            80_000u64,
        );
        let minus_one_net = (
            "pool_minus_one",
            U256::from(1_000u64),
            U256::from(79_999_999_999_999u128), // expected 80e12 - 1 - 80e12 = -1
            80_000u64,
        );
        assert_eq!(
            select_best_profit_tail_edge_net_u256(
                [minus_one_net, exact_zero_net],
                U256::from(1_000u64),
                base_fee_1_gwei,
            ),
            Some("pool_zero_net")
        );
        assert_eq!(
            select_best_profit_tail_edge_net_u256(
                [exact_zero_net, minus_one_net],
                U256::from(1_000u64),
                base_fee_1_gwei,
            ),
            Some("pool_zero_net")
        );

        // 7) Deterministic tie-breaking on exact net output:
        //    (a) Higher exact ao/ai breaks exact net-wei tie (even with lexicographically larger edge_id)
        let tie_higher_rate = (
            "z_higher_rate",
            U256::from(1_000u64),
            U256::from(200_000_000_000_000u128), // expected 200e12 - 200e12 = 0
            200_000u64,
        );
        let tie_lower_rate = (
            "a_lower_rate",
            U256::from(1_000u64),
            U256::from(100_000_000_000_000u128), // expected 100e12 - 100e12 = 0
            100_000u64,
        );
        assert_eq!(
            select_best_profit_tail_edge_net_u256(
                [tie_lower_rate, tie_higher_rate],
                U256::from(1_000u64),
                base_fee_1_gwei,
            ),
            Some("z_higher_rate")
        );
        assert_eq!(
            select_best_profit_tail_edge_net_u256(
                [tie_higher_rate, tie_lower_rate],
                U256::from(1_000u64),
                base_fee_1_gwei,
            ),
            Some("z_higher_rate")
        );

        //    (b) Identical net output, identical rate, identical ai -> lexicographically smallest edge_id
        let tie_id_b = (
            "pool_b",
            U256::from(1_000u64),
            U256::from(150_000_000_000_000u128),
            80_000u64,
        );
        let tie_id_a = (
            "pool_a",
            U256::from(1_000u64),
            U256::from(150_000_000_000_000u128),
            80_000u64,
        );
        assert_eq!(
            select_best_profit_tail_edge_net_u256(
                [tie_id_b, tie_id_a],
                U256::from(1_000u64),
                base_fee_1_gwei,
            ),
            Some("pool_a")
        );
        assert_eq!(
            select_best_profit_tail_edge_net_u256(
                [tie_id_a, tie_id_b],
                U256::from(1_000u64),
                base_fee_1_gwei,
            ),
            Some("pool_a")
        );

        //    (c) Extreme U256/u128/u64 boundaries never overflow or panic:
        assert_eq!(
            select_best_profit_tail_edge_net_u256(
                [
                    ("max_slow", U256::from(1u64), U256::MAX, u64::MAX),
                    ("max_fast", U256::from(1u64), U256::MAX, 80_000u64),
                ],
                U256::MAX,
                u128::MAX,
            ),
            Some("max_fast")
        );
    }
}
