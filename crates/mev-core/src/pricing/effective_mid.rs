//! Zero-JSON strongly-typed L0 effective-mid math, partial-fill filter, receipt hashing &
//! rational token-to-WETH reference kernel (`blockscan-effective-mid.ts` + `blockscan-amount-reference.ts`).
//!
//! Core deterministic functions merged directly from `/rust-anything gate` verified `core.rs`
//! (3,002/3,002 recorded, 5,594/5,594 fuzz, 60/60 canary, 1,102/1,102 held-out, 0 loosenings).

#![forbid(unsafe_code)]

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};

use alloy_primitives::{Address, B256, U256, keccak256};
use indexmap::IndexMap;
use num_bigint::{BigInt, Sign};
use serde::{Deserialize, Serialize};

/// Frozen production default L0 reference WETH input: `0.02 WETH` (`20_000_000_000_000_000` wei).
/// Matches Stage 0 golden baseline `729c7db1` so no caller can silently drift 10x to `0.002 WETH`.
pub const DEFAULT_EFFECTIVE_WETH_INPUT_WEI: u128 = 20_000_000_000_000_000;
/// Canonical alias for [`DEFAULT_EFFECTIVE_WETH_INPUT_WEI`] (`0.02 WETH`).
pub const DEFAULT_REFERENCE_WETH_INPUT_WEI: u128 = DEFAULT_EFFECTIVE_WETH_INPUT_WEI;
pub const DEFAULT_EFFECTIVE_INPUT_PATH_HOPS: u64 = 4;
const MAX_SAFE_INTEGER_F64: f64 = ((1u64 << 53) - 1) as f64;
pub const CANONICAL_MAINNET_WETH_ADDR: Address = Address::new([
    0xc0, 0x2a, 0xaa, 0x39, 0xb2, 0x23, 0xfe, 0x8d, 0x0a, 0x0e, 0x5c, 0x4f, 0x27, 0xea, 0xd9,
    0x08, 0x3c, 0x75, 0x6c, 0xc2,
]);

pub fn canonical_mainnet_weth() -> String {
    format!("{CANONICAL_MAINNET_WETH_ADDR:#x}")
}

pub fn native_eth_entry_token() -> String {
    format!("{:#x}", Address::ZERO)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PathStep {
    pub token_in: String,
    pub token_out: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CanonicalSource {
    pub number: f64,
    pub hash: String,
    pub generation: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockSourceAnchor {
    pub number: u64,
    pub hash: B256,
    pub generation: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EffectiveMidStatus {
    Quoted,
    MissingValuation,
    Unsupported,
    QuoteFailed,
    NoOutput,
    Cancelled,
    DisabledForRun,
}

impl EffectiveMidStatus {
    pub fn parse_str(s: &str) -> Option<Self> {
        match s {
            "quoted" => Some(Self::Quoted),
            "missing-valuation" => Some(Self::MissingValuation),
            "unsupported" => Some(Self::Unsupported),
            "quote-failed" => Some(Self::QuoteFailed),
            "no-output" => Some(Self::NoOutput),
            "cancelled" => Some(Self::Cancelled),
            "disabled-for-run" => Some(Self::DisabledForRun),
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Quoted => "quoted",
            Self::MissingValuation => "missing-valuation",
            Self::Unsupported => "unsupported",
            Self::QuoteFailed => "quote-failed",
            Self::NoOutput => "no-output",
            Self::Cancelled => "cancelled",
            Self::DisabledForRun => "disabled-for-run",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EffectiveExecutionVerification {
    pub variant_id: Option<String>,
    pub target_block: u64,
    pub script_hash: B256,
    pub receipt_hash: B256,
}

#[derive(Debug, Clone, PartialEq)]
pub struct EffectiveMidRow {
    pub edge_id: String,
    pub instance_key: String,
    pub token_in: Address,
    pub token_out: Address,
    pub amount_in: Option<U256>,
    pub amount_out: Option<U256>,
    pub amount_spent: Option<U256>,
    pub effective_mid: Option<f64>,
    pub status: EffectiveMidStatus,
    pub quoted_at: Option<BlockSourceAnchor>,
    pub execution_verification: Option<EffectiveExecutionVerification>,
    pub evm_revert_observed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawTokenRate {
    pub num: BigInt,
    pub den: BigInt,
}

impl RawTokenRate {
    pub fn from_u256_pair(num: U256, den: U256) -> Self {
        Self {
            num: u256_to_bigint(num),
            den: u256_to_bigint(den),
        }
    }

    pub fn to_u256_pair(&self) -> Option<(U256, U256)> {
        Some((bigint_to_u256(&self.num)?, bigint_to_u256(&self.den)?))
    }
}

pub fn u256_to_bigint(v: U256) -> BigInt {
    BigInt::from_bytes_be(Sign::Plus, &v.to_be_bytes::<32>())
}

pub fn bigint_to_u256(v: &BigInt) -> Option<U256> {
    let (sign, bytes) = v.to_bytes_be();
    if sign == Sign::Minus || bytes.len() > 32 {
        return None;
    }
    Some(U256::from_be_slice(&bytes))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RateEdgeSpec {
    pub edge_id: String,
    pub instance_key: String,
    pub token_in: String,
    pub token_out: String,
    pub leaves_standing_position: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairStatRow {
    pub instance_key: String,
    pub token_in: String,
    pub token_out: String,
    pub status: String,
    pub amount_in: Option<BigInt>,
    pub amount_out: Option<BigInt>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairStatsSummary {
    pub directions: usize,
    pub quoted: usize,
    pub by_status: IndexMap<String, usize>,
    pub comparable_pairs: usize,
    pub pairs_above_threshold: usize,
    pub threshold_bps: u64,
}

/// Rejects partial fills (`< 99%` of budget spent) while tolerating 1-wei rounding.
pub fn is_partial_fill_quote(amount_in: Option<&BigInt>, amount_spent: Option<&BigInt>) -> bool {
    let (Some(a_in), Some(a_spent)) = (amount_in, amount_spent) else {
        return false;
    };
    *a_in > BigInt::from(0u8)
        && a_spent + BigInt::from(1u8) < *a_in
        && a_spent * BigInt::from(100u8) < a_in * BigInt::from(99u8)
}

/// Typed `U256` convenience wrapper for [`is_partial_fill_quote`].
pub fn is_partial_fill_quote_u256(amount_in: Option<U256>, amount_spent: Option<U256>) -> bool {
    let a_in = amount_in.map(u256_to_bigint);
    let a_spent = amount_spent.map(u256_to_bigint);
    is_partial_fill_quote(a_in.as_ref(), a_spent.as_ref())
}

pub fn validate_nonneg_safe_int(v: f64, err_msg: &str) -> Result<f64, String> {
    if !v.is_finite() || v.fract() != 0.0 || !(0.0..=MAX_SAFE_INTEGER_F64).contains(&v) {
        return Err(err_msg.to_string());
    }
    Ok(v)
}

pub fn effective_input_path_hops(value: Option<f64>) -> Result<f64, String> {
    validate_nonneg_safe_int(
        value.unwrap_or(DEFAULT_EFFECTIVE_INPUT_PATH_HOPS as f64),
        "Error: invalid effective input path hops",
    )
}

pub fn normalize_effective_entry_tokens(
    entry_tokens: Option<&[String]>,
    weth: &str,
) -> Option<Vec<String>> {
    let tokens = entry_tokens?;
    let w = weth.to_lowercase();
    let mut seen = BTreeSet::new();
    let mut base = Vec::new();
    for t in tokens {
        let lower = t.to_lowercase();
        if !lower.is_empty() && lower != w && seen.insert(lower.clone()) {
            base.push(lower);
        }
    }
    if base.is_empty() {
        return None;
    }
    let native_eth = native_eth_entry_token();
    if w != native_eth && !seen.contains(&native_eth) {
        base.push(native_eth);
    }
    base.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    Some(base)
}

pub fn has_preparatory_flash_seed(
    path: &[PathStep],
    weth: &str,
    entry_tokens: Option<&BTreeSet<String>>,
) -> bool {
    let (Some(entries), Some(first)) = (entry_tokens, path.first()) else {
        return false;
    };
    if entries.is_empty() {
        return false;
    }
    let (w, out) = (weth.to_lowercase(), first.token_out.to_lowercase());
    first.token_in.to_lowercase() == w
        && out != w
        && (out == native_eth_entry_token() || entries.contains(&out))
}

pub fn formal_input_path_hops(
    path: &[PathStep],
    weth: &str,
    entry_tokens: Option<&BTreeSet<String>>,
) -> usize {
    path.len() - usize::from(has_preparatory_flash_seed(path, weth, entry_tokens))
}

pub fn resolve_effective_amount_cascade(raw: Option<&str>) -> Result<bool, String> {
    match raw {
        None | Some("0") => Ok(false),
        Some("1") => Ok(true),
        Some(_) => Err(
            "Error: SEARCHER_BLOCKSCAN_EFFECTIVE_AMOUNT_CASCADE_ENABLED must be 0 or 1".to_string(),
        ),
    }
}

pub fn effective_mid_row_carried(
    source: &CanonicalSource,
    quoted_at: Option<&CanonicalSource>,
    carried: Option<bool>,
) -> bool {
    match quoted_at {
        None => carried == Some(true),
        Some(at) => {
            at.number != source.number
                || at.hash.to_lowercase() != source.hash.to_lowercase()
                || at.generation != source.generation
        }
    }
}

pub fn fast_positive_ratio_float(num: &BigInt, den: &BigInt) -> f64 {
    let n = num.to_string().parse::<f64>().unwrap_or(f64::INFINITY);
    let d = den.to_string().parse::<f64>().unwrap_or(f64::INFINITY);
    if n > 0.0 && n.is_finite() && d > 0.0 && d.is_finite() {
        let q = n / d;
        if q > 0.0 && q.is_finite() {
            return q;
        }
    }
    let zero = BigInt::from(0u8);
    if *num <= zero || *den <= zero {
        return f64::NAN;
    }
    let (hn, hd) = (num.to_str_radix(16), den.to_str_radix(16));
    let (tn, td) = (15.min(hn.len()), 15.min(hd.len()));
    let mn = u64::from_str_radix(&hn[..tn], 16).unwrap_or(0) as f64;
    let md = u64::from_str_radix(&hd[..td], 16).unwrap_or(1) as f64;
    let exp = (hn.len() - tn) as i32 - (hd.len() - td) as i32;
    if !(-250..=250).contains(&exp) {
        return f64::NAN;
    }
    let q = (mn / md) * 16.0_f64.powi(exp);
    if q > 0.0 && q.is_finite() {
        q
    } else {
        f64::NAN
    }
}

pub fn decimal_str_to_ratio(s: &str) -> Option<RawTokenRate> {
    let lower = s.to_ascii_lowercase();
    let (mantissa, exp_s) = lower.split_once('e').unwrap_or((lower.as_str(), "0"));
    let (whole, frac) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let digits: BigInt = format!("{whole}{frac}").parse().ok()?;
    let scale = frac.len() as i32 - exp_s.parse::<i32>().ok()?;
    let ten = BigInt::from(10u8);
    Some(if scale >= 0 {
        RawTokenRate {
            num: digits,
            den: ten.pow(scale as u32),
        }
    } else {
        RawTokenRate {
            num: digits * ten.pow((-scale) as u32),
            den: BigInt::from(1u8),
        }
    })
}

pub fn gas_reference_input_with_spread_str(
    gas_wei: &BigInt,
    rate: &RawTokenRate,
    spread_bps_str: Option<&str>,
) -> Option<BigInt> {
    let spread = decimal_str_to_ratio(spread_bps_str?)?;
    let zero = BigInt::from(0u8);
    if *gas_wei <= zero || rate.num <= zero || rate.den <= zero || spread.num <= zero {
        return None;
    }
    Some(
        (gas_wei * BigInt::from(10_000u32) * &rate.den * &spread.den) / (&spread.num * &rate.num)
            + BigInt::from(1u8),
    )
}

pub fn compare_rates(a: &RawTokenRate, b: &RawTokenRate) -> Ordering {
    let (fa, fb) = (
        fast_positive_ratio_float(&a.num, &a.den),
        fast_positive_ratio_float(&b.num, &b.den),
    );
    if fa.is_finite() && fb.is_finite() {
        let (diff, tol) = (fa - fb, (fa + fb) * 1e-11);
        if diff > tol {
            return Ordering::Greater;
        }
        if diff < -tol {
            return Ordering::Less;
        }
    }
    (&a.num * &b.den).cmp(&(&b.num * &a.den))
}

fn best_rate<'a>(mut iter: impl Iterator<Item = &'a RawTokenRate>) -> Option<RawTokenRate> {
    let mut best = iter.next()?;
    for r in iter {
        if compare_rates(r, best) == Ordering::Greater {
            best = r;
        }
    }
    Some(best.clone())
}

pub fn token_to_weth_references_from_rates(
    edges: &[RateEdgeSpec],
    rates: &BTreeMap<String, RawTokenRate>,
    weth: &str,
) -> BTreeMap<String, RawTokenRate> {
    let mut pairs: IndexMap<(String, String), IndexMap<String, RawTokenRate>> = IndexMap::new();
    let weth_lower = weth.to_lowercase();
    let native_eth = native_eth_entry_token();
    let mut touches_eth = false;
    for edge in edges {
        if edge.leaves_standing_position {
            continue;
        }
        let (from, to) = (edge.token_in.to_lowercase(), edge.token_out.to_lowercase());
        if from == native_eth || to == native_eth {
            touches_eth = true;
        }
        let Some(rate) = rates.get(&edge.edge_id) else {
            continue;
        };
        if from == to {
            continue;
        }
        let insts = pairs.entry((from, to)).or_default();
        if !insts
            .get(&edge.instance_key)
            .is_some_and(|p| compare_rates(rate, p) != Ordering::Greater)
        {
            insts.insert(edge.instance_key.clone(), rate.clone());
        }
    }
    let directed: Vec<_> = pairs
        .into_iter()
        .filter_map(|((f, t), m)| Some((f, t, best_rate(m.values())?)))
        .collect();
    let one = RawTokenRate {
        num: BigInt::from(1u8),
        den: BigInt::from(1u8),
    };
    let mut marks = BTreeMap::from([(weth_lower.clone(), one.clone())]);
    if weth_lower == canonical_mainnet_weth() && touches_eth {
        marks.insert(native_eth, one);
    }
    for _ in 0..3 {
        let mut cands: IndexMap<String, Vec<RawTokenRate>> = IndexMap::new();
        for (from, to, rate) in &directed {
            if marks.contains_key(from) {
                continue;
            }
            let Some(tail) = marks.get(to) else { continue };
            cands.entry(from.clone()).or_default().push(RawTokenRate {
                num: &rate.num * &tail.num,
                den: &rate.den * &tail.den,
            });
        }
        if cands.is_empty() {
            break;
        }
        for (tok, vals) in cands {
            if let Some(best) = best_rate(vals.iter()) {
                marks.insert(tok, best);
            }
        }
    }
    marks
}

/// Projects exact `RawTokenRate` marks into `QuoteOverlay`'s `BTreeMap<Address, (U256, U256)>`.
/// Reduces by GCD only if raw product exceeds 256 bits, preserving exact `(num, den)` when in `U256`.
pub fn token_to_weth_u256_ratios(
    edges: &[RateEdgeSpec],
    rates: &BTreeMap<String, RawTokenRate>,
    weth: Address,
) -> BTreeMap<Address, (U256, U256)> {
    let weth_s = format!("{weth:#x}");
    let marks = token_to_weth_references_from_rates(edges, rates, &weth_s);
    let mut out = BTreeMap::new();
    for (tok_s, rate) in marks {
        let Ok(addr) = tok_s.parse::<Address>() else {
            continue;
        };
        if let Some(pair) = rate.to_u256_pair() {
            out.insert(addr, pair);
        } else {
            // Exact rational reduction if a 3-hop unreduced product exceeds 256 bits.
            let g = num_integer::Integer::gcd(&rate.num, &rate.den);
            let reduced = if g > BigInt::from(1u8) {
                RawTokenRate {
                    num: &rate.num / &g,
                    den: &rate.den / &g,
                }
            } else {
                rate
            };
            if let Some(pair) = reduced.to_u256_pair() {
                out.insert(addr, pair);
            }
        }
    }
    out
}

pub fn keccak256_utf8_hex(payload: &str) -> String {
    format!("0x{:x}", keccak256(payload.as_bytes()))
}

pub fn effective_mid_pair_statistics(
    rows: &[PairStatRow],
    threshold_bps: f64,
) -> Result<PairStatsSummary, String> {
    let tbps = validate_nonneg_safe_int(threshold_bps, "Error: invalid pair threshold")? as u64;
    let mut by_status: IndexMap<String, usize> = IndexMap::new();
    let mut pairs: IndexMap<String, (Vec<&PairStatRow>, Vec<&PairStatRow>)> = IndexMap::new();
    for row in rows {
        *by_status.entry(row.status.clone()).or_insert(0) += 1;
        if row.status != "quoted" || row.token_in == row.token_out {
            continue;
        }
        let fwd = row
            .token_in
            .encode_utf16()
            .cmp(row.token_out.encode_utf16())
            == Ordering::Less;
        let key = if fwd {
            format!("{}|{}", row.token_in, row.token_out)
        } else {
            format!("{}|{}", row.token_out, row.token_in)
        };
        let sides = pairs.entry(key).or_default();
        if fwd {
            sides.0.push(row);
        } else {
            sides.1.push(row);
        }
    }
    let (scale, thresh) = (BigInt::from(10_000u64), BigInt::from(10_000u64 + tbps));
    let (mut comparable_pairs, mut pairs_above_threshold) = (0usize, 0usize);
    for (_, (mut s0, mut s1)) in pairs {
        let top2 = |side: &mut Vec<&PairStatRow>| -> Vec<usize> {
            side.sort_by(
                |a, b| match (&a.amount_out, &a.amount_in, &b.amount_out, &b.amount_in) {
                    (Some(ao), Some(ai), Some(bo), Some(bi)) => (bo * ai).cmp(&(ao * bi)),
                    _ => Ordering::Equal,
                },
            );
            let mut seen = BTreeSet::new();
            side.iter()
                .enumerate()
                .filter(|(_, r)| seen.insert(r.instance_key.as_str()))
                .take(2)
                .map(|(i, _)| i)
                .collect()
        };
        let (i0, i1) = (top2(&mut s0), top2(&mut s1));
        let (mut comp, mut above) = (false, false);
        for &a_i in &i0 {
            for &b_i in &i1 {
                let (a, b) = (s0[a_i], s1[b_i]);
                if a.instance_key == b.instance_key {
                    continue;
                }
                comp = true;
                match (&a.amount_out, &a.amount_in, &b.amount_out, &b.amount_in) {
                    (Some(ao), Some(ai), Some(bo), Some(bi))
                        if ao * bo * &scale > ai * bi * &thresh =>
                    {
                        above = true;
                    }
                    _ => {}
                }
            }
        }
        if comp {
            comparable_pairs += 1;
        }
        if above {
            pairs_above_threshold += 1;
        }
    }
    Ok(PairStatsSummary {
        directions: rows.len(),
        quoted: by_status.get("quoted").copied().unwrap_or(0),
        by_status,
        comparable_pairs,
        pairs_above_threshold,
        threshold_bps: tbps,
    })
}
