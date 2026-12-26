//! Zero-flash `CLAIM_EXIT` exit-path selector and BotVM calldata assembler.
//! Ports `listener/src/searcher/claim/claim-exit-planner.ts`.

#![forbid(unsafe_code)]

use crate::adapters::AdapterRegistry;
use crate::botvm_executor::{
    build_execute_calldata, build_raw_execute_calldata, can_use_raw_execute_calldata,
};
use crate::compiler::compile_plan;
use crate::constants::{WETH_LOWER, ZERO_ADDR_LOWER};
use crate::encoder::hex_to_bytes;
use crate::runtime_amount_program::checksum_address;
use crate::types::{BribePaymentMode, ResolvedParam, ResolvedPlan, ResolvedPlanNode};
use crate::v4_dynamic_compiler::LegInputMode;
use alloy_primitives::Address;
use indexmap::IndexMap;
use mev_contracts::BlockSnapshot;
use num_bigint::{BigInt, Sign};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExitScreenEdge {
    pub edge_id: String,
    pub token_in: String,
    pub token_out: String,
    pub amount_in: BigInt,
    pub amount_out: BigInt,
    pub instance_key: String,
    pub resources: BTreeSet<String>,
    pub leaves_standing_position: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaimExitCandidate {
    pub settlement_token: String,
    pub hops: u8,
    pub exit_edge_ids: Vec<String>,
    pub expected_out: BigInt,
    pub expected_eth_value: Option<BigInt>,
    pub effective_bribe_mode: BribePaymentMode,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimCompiledExitLeg {
    pub token_in: String,
    pub token_out: String,
    pub program: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_mode: Option<String>,
}

impl ClaimCompiledExitLeg {
    pub fn with_mode(
        token_in: String,
        token_out: String,
        program: String,
        input_mode: Option<LegInputMode>,
    ) -> Self {
        Self {
            token_in,
            token_out,
            program,
            input_mode: input_mode.map(|_| "maximum".to_string()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AssembledClaimExecutionPlan {
    pub root: ResolvedPlanNode,
    pub script_bytes: Vec<u8>,
    pub calldata: String,
    pub claim_token: String,
    pub settlement_token: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaimBuiltPlan {
    pub candidate: ClaimExitCandidate,
    pub plan: ResolvedPlan,
    pub script_bytes: Vec<u8>,
    pub calldata: String,
}

fn can_pay_bribe_via_coinbase(mode: BribePaymentMode, profit_token: &str) -> bool {
    mode == BribePaymentMode::CoinbaseTransfer && profit_token.eq_ignore_ascii_case(WETH_LOWER)
}

fn resources_disjoint(a: &BTreeSet<String>, b: &BTreeSet<String>) -> bool {
    a.is_disjoint(b)
}

/// Builds `CLAIM_EXIT` screening edges directly from the unified canonical [`BlockSnapshot`]
/// (`StaticTopology` + `QuoteOverlay::quotes`), guaranteeing Claim exit path selection reads
/// the exact same per-block quote map, topology, standing-position exclusions, and disabled /
/// removed edge sets as swap-cycle enumeration (`D9` + Claim Unity).
pub fn exit_edges_from_block_snapshot(
    snapshot: &BlockSnapshot,
    extra_disabled_edge_ids: Option<&BTreeSet<String>>,
) -> Vec<ExitScreenEdge> {
    let topo = &snapshot.static_topology;
    let overlay = &snapshot.quote_overlay;
    let mut edges = Vec::new();
    for rec in &topo.edges {
        if rec.is_standby
            || !rec.conversion
            || rec.leaves_standing_position
            || topo.standby_edge_ids.contains(&rec.edge_id)
            || overlay.disabled_edge_ids.contains(&rec.edge_id)
            || overlay.removed_edge_ids.contains(&rec.edge_id)
            || extra_disabled_edge_ids.is_some_and(|d| d.contains(&rec.edge_id))
            || rec.token_in == rec.token_out
        {
            continue;
        }
        let Some(quote) = overlay.quotes.get(&rec.edge_id) else {
            continue;
        };
        if quote.amount_in_raw.is_zero() || quote.amount_out_raw.is_zero() {
            continue;
        }
        let amount_in =
            BigInt::from_bytes_be(Sign::Plus, &quote.amount_in_raw.to_be_bytes::<32>());
        let amount_out =
            BigInt::from_bytes_be(Sign::Plus, &quote.amount_out_raw.to_be_bytes::<32>());
        let mut resources = BTreeSet::new();
        let inst_low = rec.instance_key.to_ascii_lowercase();
        if !inst_low.is_empty() {
            resources.insert(inst_low.clone());
        }
        if !rec.state_resource_key.is_empty() {
            resources.insert(rec.state_resource_key.to_ascii_lowercase());
        }
        if !rec.pool_address.is_zero() {
            resources.insert(format!("{:#x}", rec.pool_address));
        }
        for r in &rec.conflict_resources {
            if !r.is_empty() {
                resources.insert(r.to_ascii_lowercase());
            }
        }
        edges.push(ExitScreenEdge {
            edge_id: rec.edge_id.clone(),
            token_in: format!("{:#x}", rec.token_in),
            token_out: format!("{:#x}", rec.token_out),
            amount_in,
            amount_out,
            instance_key: inst_low,
            resources,
            leaves_standing_position: rec.leaves_standing_position,
        });
    }
    edges
}

/// Values `raw_amount` of `token` in WETH wei using the unified [`BlockSnapshot`]'s
/// `quote_overlay.token_to_weth_ratios` (`D9` + Claim Unity).
pub fn value_token_in_weth_from_block_snapshot(
    snapshot: &BlockSnapshot,
    token: &str,
    raw_amount: &BigInt,
) -> Option<BigInt> {
    let zero = BigInt::from(0u8);
    if raw_amount <= &zero {
        return None;
    }
    let (addr, _): (Address, String) = checksum_address(token).ok()?;
    if format!("{addr:#x}").eq_ignore_ascii_case(WETH_LOWER) {
        return Some(raw_amount.clone());
    }
    let rate = snapshot
        .quote_overlay
        .token_to_weth_ratios
        .get(&addr)
        .filter(|r| r.is_valid())?;
    let num = BigInt::from(rate.num.clone());
    let den = BigInt::from(rate.den.clone());
    let valued = (raw_amount * num) / den;
    (valued > zero).then_some(valued)
}

/// Chooses candidate `CLAIM_EXIT` exit paths (`T -> S` where `S ∈ settlement_tokens`)
/// for fixed surplus `surplus_amount` up to 2 hops.
#[allow(clippy::too_many_arguments)]
pub fn select_claim_exit_paths<FVal>(
    claim_token_raw: &str,
    surplus_amount: &BigInt,
    settlement_tokens: &BTreeSet<String>,
    exit_edges: &[ExitScreenEdge],
    configured_bribe_mode: BribePaymentMode,
    max_candidates: usize,
    mut value_in_eth: FVal,
) -> Vec<ClaimExitCandidate>
where
    FVal: FnMut(&str, &BigInt) -> Option<BigInt>,
{
    let zero = BigInt::from(0u8);
    if surplus_amount <= &zero {
        return Vec::new();
    }
    let Ok((_, claim_cs)) = checksum_address(claim_token_raw) else {
        return Vec::new();
    };
    let claim_token = claim_cs.to_ascii_lowercase();

    let mut settlement_set = BTreeSet::<String>::new();
    for tok in settlement_tokens {
        if let Ok((_, cs)) = checksum_address(tok) {
            let low = cs.to_ascii_lowercase();
            if low != ZERO_ADDR_LOWER {
                settlement_set.insert(low);
            }
        }
    }

    let mut by_token_in: BTreeMap<String, Vec<&ExitScreenEdge>> = BTreeMap::new();
    for e in exit_edges {
        if e.leaves_standing_position || e.amount_in <= zero || e.amount_out <= zero {
            continue;
        }
        let tin = e.token_in.to_ascii_lowercase();
        let tout = e.token_out.to_ascii_lowercase();
        if tin == tout {
            continue;
        }
        by_token_in.entry(tin).or_default().push(e);
    }

    let mut best_per_settlement: BTreeMap<(String, u8), ClaimExitCandidate> = BTreeMap::new();
    let mut record = |cand: ClaimExitCandidate| {
        let key = (cand.settlement_token.clone(), cand.hops);
        match best_per_settlement.get(&key) {
            Some(prev) if prev.expected_out >= cand.expected_out => {}
            _ => {
                best_per_settlement.insert(key, cand);
            }
        }
    };

    let mut val_out = |tok: &str, amt: &BigInt| -> Option<BigInt> {
        if amt <= &zero {
            return Some(zero.clone());
        }
        if tok.eq_ignore_ascii_case(WETH_LOWER) {
            return Some(amt.clone());
        }
        value_in_eth(tok, amt)
    };

    let zero_hop_valid = settlement_set.contains(&claim_token);
    if zero_hop_valid {
        record(ClaimExitCandidate {
            settlement_token: claim_token.clone(),
            hops: 0,
            exit_edge_ids: Vec::new(),
            expected_out: surplus_amount.clone(),
            expected_eth_value: val_out(&claim_token, surplus_amount),
            effective_bribe_mode: if can_pay_bribe_via_coinbase(configured_bribe_mode, &claim_token)
            {
                BribePaymentMode::CoinbaseTransfer
            } else {
                BribePaymentMode::GasPriorityFee
            },
        });
    }

    let need_non_weth_search = !zero_hop_valid;
    let need_weth_conv =
        zero_hop_valid && claim_token != WETH_LOWER && settlement_set.contains(WETH_LOWER);

    if need_non_weth_search || need_weth_conv {
        if let Some(first_hops) = by_token_in.get(&claim_token) {
            // 1-hop: T -> S
            for h1 in first_hops {
                let s = h1.token_out.to_ascii_lowercase();
                if !settlement_set.contains(&s) {
                    continue;
                }
                if !need_non_weth_search && s != WETH_LOWER {
                    continue;
                }
                let out1 = (surplus_amount * &h1.amount_out) / &h1.amount_in;
                if out1 <= zero {
                    continue;
                }
                record(ClaimExitCandidate {
                    settlement_token: s.clone(),
                    hops: 1,
                    exit_edge_ids: vec![h1.edge_id.clone()],
                    expected_eth_value: val_out(&s, &out1),
                    expected_out: out1,
                    effective_bribe_mode: if can_pay_bribe_via_coinbase(configured_bribe_mode, &s)
                    {
                        BribePaymentMode::CoinbaseTransfer
                    } else {
                        BribePaymentMode::GasPriorityFee
                    },
                });
            }

            // 2-hop: T -> M -> S (top-4 per M)
            let mut top_by_mid: BTreeMap<String, Vec<(&ExitScreenEdge, BigInt)>> = BTreeMap::new();
            for h1 in first_hops {
                let mid = h1.token_out.to_ascii_lowercase();
                if mid == claim_token || settlement_set.contains(&mid) {
                    continue;
                }
                let out1 = (surplus_amount * &h1.amount_out) / &h1.amount_in;
                if out1 <= zero {
                    continue;
                }
                top_by_mid.entry(mid).or_default().push((h1, out1));
            }
            for list in top_by_mid.values_mut() {
                list.sort_by(|a, b| b.1.cmp(&a.1));
                list.truncate(4);
            }

            for (mid, first_list) in &top_by_mid {
                let Some(second_hops) = by_token_in.get(mid) else {
                    continue;
                };
                for h2 in second_hops {
                    let s = h2.token_out.to_ascii_lowercase();
                    if s == claim_token || s == *mid || !settlement_set.contains(&s) {
                        continue;
                    }
                    if !need_non_weth_search && s != WETH_LOWER {
                        continue;
                    }
                    for (h1, out1) in first_list {
                        if h1.instance_key.eq_ignore_ascii_case(&h2.instance_key)
                            || !resources_disjoint(&h1.resources, &h2.resources)
                        {
                            continue;
                        }
                        let out2 = (out1 * &h2.amount_out) / &h2.amount_in;
                        if out2 <= zero {
                            continue;
                        }
                        record(ClaimExitCandidate {
                            settlement_token: s.clone(),
                            hops: 2,
                            exit_edge_ids: vec![h1.edge_id.clone(), h2.edge_id.clone()],
                            expected_eth_value: val_out(&s, &out2),
                            expected_out: out2,
                            effective_bribe_mode: if can_pay_bribe_via_coinbase(
                                configured_bribe_mode,
                                &s,
                            ) {
                                BribePaymentMode::CoinbaseTransfer
                            } else {
                                BribePaymentMode::GasPriorityFee
                            },
                        });
                    }
                }
            }
        }
    }

    let mut all: Vec<ClaimExitCandidate> = best_per_settlement.into_values().collect();
    all.sort_by(|a, b| match (&a.expected_eth_value, &b.expected_eth_value) {
        (Some(av), Some(bv)) if av != bv => bv.cmp(av),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        _ => a
            .hops
            .cmp(&b.hops)
            .then_with(|| b.expected_out.cmp(&a.expected_out))
            .then_with(|| a.settlement_token.cmp(&b.settlement_token)),
    });
    all.truncate(max_candidates.max(1));
    all
}

pub struct AssembleClaimExecutionPlanInput<'a> {
    pub claim_action_adapter_id: &'a str,
    pub claim_target: &'a str,
    pub claim_program_hex: &'a str,
    pub claim_token: &'a str,
    pub settlement_token: &'a str,
    pub exit_legs: &'a [ClaimCompiledExitLeg],
    pub executor: &'a str,
    pub minimum_return: &'a BigInt,
    pub quote_tolerance_raw_units: Option<&'a BigInt>,
    pub prefer_raw_entry: bool,
}

/// Canonical Claim execution plan & BotVM calldata assembler (`assembleClaimExecutionPlan`).
pub fn assemble_claim_execution_plan(
    input: &AssembleClaimExecutionPlanInput<'_>,
    registry: &AdapterRegistry,
) -> Option<AssembledClaimExecutionPlan> {
    let (_, executor) = checksum_address(input.executor).ok()?;
    let (_, claim_token) = checksum_address(input.claim_token).ok()?;
    let (_, settlement_token) = checksum_address(input.settlement_token).ok()?;
    if input.claim_action_adapter_id.is_empty()
        || input.claim_program_hex.is_empty()
        || hex_to_bytes(input.claim_program_hex).is_err()
    {
        return None;
    }
    let zero = BigInt::from(0u8);
    let one = BigInt::from(1u8);
    if input.minimum_return < &one {
        return None;
    }
    let tol = input.quote_tolerance_raw_units.unwrap_or(&zero);
    if tol < &zero {
        return None;
    }

    if input.exit_legs.is_empty() {
        if !claim_token.eq_ignore_ascii_case(&settlement_token) {
            return None;
        }
    } else {
        if !input.exit_legs[0]
            .token_in
            .eq_ignore_ascii_case(&claim_token)
        {
            return None;
        }
        if !input
            .exit_legs
            .last()?
            .token_out
            .eq_ignore_ascii_case(&settlement_token)
        {
            return None;
        }
        for i in 1..input.exit_legs.len() {
            if !input.exit_legs[i]
                .token_in
                .eq_ignore_ascii_case(&input.exit_legs[i - 1].token_out)
            {
                return None;
            }
        }
    }

    let exit_legs_json = serde_json::to_string(input.exit_legs).ok()?;
    let mut params = IndexMap::new();
    params.insert(
        "claimActionAdapterId".to_string(),
        ResolvedParam::String(input.claim_action_adapter_id.to_string()),
    );
    params.insert(
        "claimTarget".to_string(),
        ResolvedParam::String(input.claim_target.to_string()),
    );
    params.insert(
        "claimProgram".to_string(),
        ResolvedParam::String(input.claim_program_hex.to_string()),
    );
    params.insert("exitLegs".to_string(), ResolvedParam::String(exit_legs_json));
    params.insert(
        "minimumReturn".to_string(),
        ResolvedParam::BigInt(input.minimum_return.clone()),
    );
    params.insert(
        "quoteToleranceRawUnits".to_string(),
        ResolvedParam::BigInt(tol.clone()),
    );

    let root = ResolvedPlanNode {
        adapter_id: "runtime-claim-exit-flow".to_string(),
        target: executor.clone(),
        token_in: claim_token.clone(),
        token_out: settlement_token.clone(),
        amount: zero,
        params,
        children: Vec::new(),
    };

    let script_bytes = compile_plan(&root, &executor, registry, None).ok()?;
    let calldata = if input.prefer_raw_entry && can_use_raw_execute_calldata(&script_bytes) {
        build_raw_execute_calldata(&script_bytes).unwrap_or_else(|_| build_execute_calldata(&script_bytes))
    } else {
        build_execute_calldata(&script_bytes)
    };

    Some(AssembledClaimExecutionPlan {
        root,
        script_bytes,
        calldata,
        claim_token,
        settlement_token,
    })
}

#[allow(clippy::too_many_arguments)]
pub fn build_claim_exit_plan(
    claim_action_adapter_id: &str,
    claim_target: &str,
    claim_program_hex: &str,
    claim_token: &str,
    candidate: ClaimExitCandidate,
    exit_legs: &[ClaimCompiledExitLeg],
    executor: &str,
    minimum_return: Option<&BigInt>,
    quote_tolerance_raw_units: Option<&BigInt>,
    prefer_raw_entry: bool,
    registry: &AdapterRegistry,
) -> Option<ClaimBuiltPlan> {
    if candidate.expected_out <= BigInt::from(0u8)
        || exit_legs.len() != candidate.exit_edge_ids.len()
    {
        return None;
    }
    let one = BigInt::from(1u8);
    let assembled = assemble_claim_execution_plan(
        &AssembleClaimExecutionPlanInput {
            claim_action_adapter_id,
            claim_target,
            claim_program_hex,
            claim_token,
            settlement_token: &candidate.settlement_token,
            exit_legs,
            executor,
            minimum_return: minimum_return.unwrap_or(&one),
            quote_tolerance_raw_units,
            prefer_raw_entry,
        },
        registry,
    )?;
    let plan = ResolvedPlan {
        root: assembled.root,
        net_profit: candidate.expected_out.clone(),
        profit_token: assembled.settlement_token,
        flash_amount: BigInt::from(0u8),
        template_name: "CLAIM_EXIT".to_string(),
    };
    Some(ClaimBuiltPlan {
        candidate,
        plan,
        script_bytes: assembled.script_bytes,
        calldata: assembled.calldata,
    })
}
