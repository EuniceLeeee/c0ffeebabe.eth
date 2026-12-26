//! Shared pure-Rust whale extrapolation grid arithmetic (`P0-B1`) consumed by both
//! `mev-revm::revm_core` and `mev-graph-enum::deadline_grid_abi` without cyclic crate deps.

#![forbid(unsafe_code)]

use alloy_primitives::{I256, U256, U512};

pub const BASE_FEE_MAX_CHANGE_DENOMINATOR: u64 = 8;

/// Exact EIP-1559 `nextBlockBaseFee` formula shared by `mev-revm` and `mev-graph-enum`.
pub fn next_block_base_fee(
    base_fee_per_gas: Option<I256>,
    gas_used: Option<U256>,
    gas_limit: Option<I256>,
) -> Option<U512> {
    let (bf_i, gu, gl_i) = (base_fee_per_gas?, gas_used?, gas_limit?);
    if bf_i <= I256::ZERO || gl_i <= I256::ZERO {
        return None;
    }
    let base_fee = U512::from(bf_i.into_raw());
    let gas_limit = U512::from(gl_i.into_raw());
    let gas_used_512 = U512::from(gu);
    let gas_target = gas_limit / U512::from(2u64);
    if gas_target.is_zero() || gas_used_512 == gas_target {
        return Some(base_fee);
    }
    let denom = U512::from(BASE_FEE_MAX_CHANGE_DENOMINATOR);
    if gas_used_512 > gas_target {
        let delta = ((base_fee * (gas_used_512 - gas_target)) / gas_target / denom)
            .max(U512::from(1u64));
        Some(base_fee + delta)
    } else {
        let delta = (base_fee * (gas_target - gas_used_512)) / gas_target / denom;
        Some(base_fee - delta)
    }
}

pub const MAX_PARAMETRIC_U128: u128 = u128::MAX;
pub const MIN_WHALE_TOP_COARSE_WETH: u128 = 32_000_000_000_000_000_000;
/// Mainnet WETH address bytes (`0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2`).
pub const WETH_ADDR_BYTES: [u8; 20] = [
    0xc0, 0x2a, 0xaa, 0x39, 0xb2, 0x23, 0xfe, 0x8d, 0x0a, 0x0e, 0x5c, 0x4f, 0x27, 0xea, 0xd9,
    0x08, 0x3c, 0x75, 0x6c, 0xc2,
];

#[inline]
fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn decode_address_20(raw: &str) -> Option<[u8; 20]> {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() != 42 || bytes[0] != b'0' || (bytes[1] != b'x' && bytes[1] != b'X') {
        return None;
    }
    let body = &bytes[2..];
    let mut out = [0u8; 20];
    for (i, slot) in out.iter_mut().enumerate() {
        let hi = hex_nibble(body[i * 2])?;
        let lo = hex_nibble(body[i * 2 + 1])?;
        *slot = (hi << 4) | lo;
    }
    Some(out)
}

#[inline]
fn u512_to_u256(v: U512) -> Option<U256> {
    let limbs = v.as_limbs();
    if limbs[4] != 0 || limbs[5] != 0 || limbs[6] != 0 || limbs[7] != 0 {
        None
    } else {
        Some(U256::from_limbs([limbs[0], limbs[1], limbs[2], limbs[3]]))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WhaleExtrapolationGrid {
    pub eff_cap: U256,
    pub whale_grid: Vec<U256>,
}

/// Exact port of `eth-simulate-v1.ts::buildWhaleExtrapolationGrid` (`L426-L469`, `P0-B1`).
pub fn build_whale_extrapolation_grid(
    amount_token: &str,
    sorted_amounts: &[U256],
    max_amount_in: Option<U256>,
    first_status_ok: bool,
    first_pre_balance: U256,
    first_post_balance: U256,
    first_best_amount: U256,
) -> Option<WhaleExtrapolationGrid> {
    if sorted_amounts.len() < 2 || !first_status_ok || first_post_balance <= first_pre_balance {
        return None;
    }
    let (seed, top) = (*sorted_amounts.first()?, *sorted_amounts.last()?);
    if seed.is_zero() || top.is_zero() {
        return None;
    }
    if decode_address_20(amount_token) == Some(WETH_ADDR_BYTES) {
        if top < U256::from(MIN_WHALE_TOP_COARSE_WETH) {
            return None;
        }
    } else if U512::from(top) < U512::from(seed) * U512::from(500u64) {
        return None;
    }

    let max_u128 = U256::from(MAX_PARAMETRIC_U128);
    let cap = max_amount_in
        .filter(|m| !m.is_zero())
        .map_or(U256::ZERO, |m| m.min(max_u128));
    if U512::from(cap) <= (U512::from(top) * U512::from(5u64)) / U512::from(4u64) {
        return None;
    }
    if U512::from(first_best_amount) < (U512::from(top) * U512::from(9u64)) / U512::from(10u64) {
        return None;
    }
    let max_u128_512 = U512::from(MAX_PARAMETRIC_U128);
    let ceiling = u512_to_u256((U512::from(top) * U512::from(32u64)).min(max_u128_512))?;
    let eff_cap = cap.min(ceiling);
    if eff_cap <= top {
        return None;
    }

    let eff_cap_512 = U512::from(eff_cap);
    let mut whale_grid: Vec<U256> = Vec::with_capacity(4);
    for mult in [1u64, 4u64, 16u64] {
        let cand_512 = U512::from(top) * U512::from(mult);
        if !cand_512.is_zero() && cand_512 < eff_cap_512 && cand_512 <= max_u128_512 {
            if let Some(cand) = u512_to_u256(cand_512) {
                if !whale_grid.contains(&cand) {
                    whale_grid.push(cand);
                }
            }
        }
    }
    if !whale_grid.contains(&eff_cap) {
        whale_grid.push(eff_cap);
    }
    whale_grid.sort();
    (whale_grid.len() >= 2).then_some(WhaleExtrapolationGrid {
        eff_cap,
        whale_grid,
    })
}
