//! Unified Claim Sizing Unity (`mev-core::sizing::claim`).
//!
//! Enforces complete architectural unity between Claim and Swap Backrun / BlockScan:
//! 1. Reads exit edges & token-to-WETH valuations directly from the canonical shared
//!    [`mev_contracts::BlockSnapshot`] via `mev_botvm::claim_exit_planner::exit_edges_from_block_snapshot`
//!    and `value_token_in_weth_from_block_snapshot`;
//! 2. Verifies Claim proof via `mev_selector_vm::domains::verify_declarative_claim_proof`
//!    (**`P0-19` native ETH proof mandatory — fails closed when native ETH `native_deltas` is absent
//!    or mismatched!**) AND numeric conservation via `crate::accept::evaluate_claim_conservation`;
//! 3. Compiles each candidate exit path via shared `mev_botvm::claim_exit_planner::build_claim_exit_plan`
//!    (which invokes shared `mev_botvm::compile_plan`);
//! 4. Simulates compiled Claim calldata on `RevmCoreInner` under R-12 clean `base_r3a_overrides`
//!    and R-21 `< 1 ms` `cancel_flag` checks;
//! 5. Settles through the **EXACT SAME [`SettlementAndPacker`]** as BlockScan & all 5 Swap Backrun
//!    modes, emitting canonical [`mev_contracts::WaveCandidate`]!
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`
//! - ZERO `napi`
//! - ZERO raw `SystemTime::now()` (all time via `RuntimeClock`)
//! - ZERO runtime `.unwrap()` / `.expect()`

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet};

use alloy_primitives::{Address, U256};
use mev_botvm::adapters::AdapterRegistry;
use mev_botvm::claim_exit_planner::{
    build_claim_exit_plan, exit_edges_from_block_snapshot, select_claim_exit_paths,
    value_token_in_weth_from_block_snapshot, ClaimCompiledExitLeg, ClaimExitCandidate,
};
use mev_botvm::types::BribePaymentMode as BotVmBribeMode;
use mev_contracts::{BlockSnapshot, RuntimeClock};
use mev_revm::revm_core::RevmCoreInner;
use mev_selector_vm::domains::verify_declarative_claim_proof;
use mev_selector_vm::request_program::{AdapterRequest, AdapterRequestResult, CanonicalSource};
use num_bigint::BigInt;

use crate::accept::evaluate_claim_conservation;
use crate::ready::WETH_ADDRESS;
use crate::settlement::{
    assert_r3a_overrides_clean, bigint_to_u256_checked, u256_to_bigint, SettlementAndPacker,
    SettlementCandidateInput, SettlementExecutionContext, WaveDependencyVersions,
    WaveSettlementOutcome,
};

/// Mandatory Claim proof + conservation evidence verified fail-closed before sizing (`P0-19`, `P0-10`).
#[derive(Debug, Clone)]
pub struct ClaimProofVerificationInput {
    pub request: AdapterRequest,
    pub result: AdapterRequestResult,
    pub source: CanonicalSource,
    /// Claimed token output (`0x0000000000000000000000000000000000000000` for native ETH!).
    pub token_out: String,
    pub other_tokens: Vec<String>,
    pub natural_surplus: U256,
    pub quoted_surplus: U256,
    pub rounding_raw_units: U256,
    pub allow_sibling_positive_inflow: bool,
}

/// Explicit 3-way independent Claim conservation proof (`P0-10`) preventing self-comparison:
/// 1. `natural_surplus_amount` independently read from protocol accounting state
///    (`natural_surplus_source_verified == true` + non-empty `natural_surplus_source_label`);
/// 2. `quoted_claimable_amount` from the claim quote / exit-plan preview;
/// 3. `actual_claimed_delta` independently measured via REVM post-execution balance delta
///    (`actual_claimed_simulated_on_revm == true`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedThreeWayClaimProof {
    pub natural_surplus_amount: U256,
    pub natural_surplus_source_verified: bool,
    pub natural_surplus_source_label: String,
    pub quoted_claimable_amount: U256,
    pub actual_claimed_delta: U256,
    pub actual_claimed_simulated_on_revm: bool,
    pub rounding_raw_units: U256,
}

/// Fail-closed validator for [`VerifiedThreeWayClaimProof`] (`P0-10`).
/// Rejects any self-comparison where protocol state read was unverified, REVM post-execution
/// balance delta was not independently simulated, or any of the 3 values violate conservation.
pub fn verify_three_way_claim_conservation(
    proof: &VerifiedThreeWayClaimProof,
) -> Result<(), String> {
    if !proof.natural_surplus_source_verified {
        return Err(
            "claim_p0_10: natural_surplus_source_verified is false (independent protocol state read required)"
                .to_string(),
        );
    }
    if proof.natural_surplus_source_label.trim().is_empty() {
        return Err("claim_p0_10: missing natural_surplus_source_label".to_string());
    }
    if !proof.actual_claimed_simulated_on_revm {
        return Err(
            "claim_p0_10: actual_claimed_delta was not independently simulated on REVM".to_string(),
        );
    }
    if proof.natural_surplus_amount.is_zero() {
        return Err("claim_p0_10: natural_surplus_amount must be positive".to_string());
    }
    if proof.quoted_claimable_amount.is_zero() {
        return Err("claim_p0_10: quoted_claimable_amount must be positive".to_string());
    }
    if proof.actual_claimed_delta.is_zero() {
        return Err("claim_p0_10: actual_claimed_delta must be positive".to_string());
    }
    // 1. actual_claimed_delta <= natural_surplus_amount within rounding tolerance
    evaluate_claim_conservation(
        proof.natural_surplus_amount,
        proof.actual_claimed_delta,
        proof.rounding_raw_units,
    )?;
    // 2. quoted_claimable_amount <= natural_surplus_amount within rounding tolerance
    evaluate_claim_conservation(
        proof.natural_surplus_amount,
        proof.quoted_claimable_amount,
        proof.rounding_raw_units,
    )?;
    // 3. |actual_claimed_delta - quoted_claimable_amount| <= rounding_raw_units
    let diff = proof
        .actual_claimed_delta
        .abs_diff(proof.quoted_claimable_amount);
    if diff > proof.rounding_raw_units {
        return Err(format!(
            "claim_p0_10: actual_claimed_delta ({}) diverges from quoted_claimable_amount ({}) by {} > tol ({})",
            proof.actual_claimed_delta,
            proof.quoted_claimable_amount,
            diff,
            proof.rounding_raw_units
        ));
    }
    Ok(())
}

/// Extracts the actual REVM post-execution balance delta for `executor` on `proof.token_out`
/// directly from `proof.result` (`ObservedEffects`), failing closed if provenance or effects are
/// absent or non-positive (`P0-10`).
pub fn extract_revm_actual_claimed_delta(
    proof: &ClaimProofVerificationInput,
    executor: Address,
) -> Result<U256, String> {
    let (provenance, effects) = match &proof.result {
        AdapterRequestResult::Ok {
            provenance,
            effects: Some(effects),
            ..
        } => (provenance, effects),
        AdapterRequestResult::Ok { effects: None, .. } => {
            return Err("claim_p0_10: missing REVM observed effects for actual_claimed_delta".into());
        }
        AdapterRequestResult::Failed { .. } => {
            return Err("claim_p0_10: REVM claim simulation result failed".into());
        }
    };
    if provenance.kind.trim().is_empty() || provenance.fingerprint.trim().is_empty() {
        return Err(
            "claim_p0_10: missing trusted REVM provenance for actual_claimed_delta".to_string(),
        );
    }
    let token_out_addr = parse_address_hex(&proof.token_out)
        .ok_or_else(|| format!("claim_p0_10: invalid token_out address '{}'", proof.token_out))?;
    let actual_bi = if token_out_addr.is_zero() {
        let native_deltas = effects
            .native_deltas
            .as_ref()
            .ok_or_else(|| "claim_p0_10: missing REVM native_deltas".to_string())?;
        let mut matched: Vec<&BigInt> = Vec::new();
        for row in native_deltas {
            if parse_address_hex(&row.account) == Some(executor) {
                matched.push(&row.delta);
            }
        }
        if matched.len() != 1 {
            return Err(format!(
                "claim_p0_10: expected exactly 1 native ETH delta for executor, got {}",
                matched.len()
            ));
        }
        matched[0]
    } else {
        let token_deltas = effects
            .token_deltas
            .as_ref()
            .ok_or_else(|| "claim_p0_10: missing REVM token_deltas".to_string())?;
        let mut matched: Vec<&BigInt> = Vec::new();
        for row in token_deltas {
            if parse_address_hex(&row.token) == Some(token_out_addr)
                && parse_address_hex(&row.account) == Some(executor)
            {
                matched.push(&row.delta);
            }
        }
        if matched.len() != 1 {
            return Err(format!(
                "claim_p0_10: expected exactly 1 token delta for executor on {}, got {}",
                proof.token_out,
                matched.len()
            ));
        }
        matched[0]
    };

    bigint_to_u256_checked(actual_bi)
        .filter(|v| !v.is_zero())
        .ok_or_else(|| {
            format!("claim_p0_10: REVM actual_claimed_delta must be positive, got {actual_bi}")
        })
}

/// Complete Claim opportunity input for [`evaluate_claim_opportunity`].
#[derive(Debug, Clone)]
pub struct ClaimOpportunityInput {
    pub claim_id: String,
    pub claim_action_adapter_id: String,
    pub claim_target: String,
    pub claim_program_hex: String,
    /// ERC-20 token received on-chain after claim (or wrapped WETH for native ETH claims after wrap).
    pub claim_token: Address,
    pub surplus_amount: U256,
    /// Eligible settlement tokens (lowercase or checksummed hex addresses, e.g. WETH/USDC/USDT).
    pub settlement_tokens: BTreeSet<String>,
    pub extra_disabled_edge_ids: Option<BTreeSet<String>>,
    pub max_exit_candidates: usize,
    pub quote_tolerance_raw_units: U256,
    pub configured_bribe_mode: BotVmBribeMode,
    pub prefer_raw_entry: bool,
    pub proof: ClaimProofVerificationInput,
    /// Pre-compiled exit legs keyed by `edge_id` (matching `BlockSnapshot` exit edges).
    pub compiled_exit_legs_by_edge_id: BTreeMap<String, ClaimCompiledExitLeg>,
    /// Conflict resource keys for the claim target itself.
    pub claim_conflict_resources: Vec<String>,
    pub dependencies: WaveDependencyVersions,
    pub pre_balance_slot_by_token: BTreeMap<Address, U256>,
    pub simulation_gas_limit: u64,
}

/// Evaluation trace for a single compiled Claim exit path candidate.
#[derive(Debug, Clone)]
pub struct ClaimExitCandidateEval {
    pub candidate: ClaimExitCandidate,
    pub settlement_token_address: Address,
    pub compiled_calldata_hex: String,
    pub sim_ok: bool,
    pub sim_gross_profit_raw: U256,
    pub sim_gross_profit_weth: U256,
    pub sim_gas_used: u64,
    pub sim_pre_balance: U256,
    pub sim_error: Option<String>,
}

/// Result returned by [`evaluate_claim_opportunity`].
#[derive(Debug, Clone)]
pub struct ClaimSizingOutcome {
    pub claim_id: String,
    pub proof_verified: bool,
    pub conservation_verified: bool,
    pub cancelled: bool,
    pub exit_edges_scanned: usize,
    pub evaluated_candidates: Vec<ClaimExitCandidateEval>,
    pub settlement: Option<WaveSettlementOutcome>,
    pub rejection_reason: Option<String>,
}

fn parse_address_hex(raw: &str) -> Option<Address> {
    raw.trim().parse::<Address>().ok()
}

/// Unified pure-Rust Claim opportunity evaluation (`Claim Sizing Unity`):
/// - Checks R-21 `cancel_flag` + `RuntimeClock` deadline;
/// - Verifies Claim proof via `mev_selector_vm::domains::verify_declarative_claim_proof` (`P0-19`
///   native ETH proof mandatory!) and conservation via `crate::accept::evaluate_claim_conservation`;
/// - Reads canonical `BlockSnapshot` via `mev_botvm::claim_exit_planner::exit_edges_from_block_snapshot`
///   and `value_token_in_weth_from_block_snapshot`;
/// - Compiles exit plans via shared `mev_botvm::claim_exit_planner::build_claim_exit_plan` (`compile_plan`);
/// - Simulates on `RevmCoreInner` with strictly R-12 clean `base_r3a_overrides`;
/// - Settles through the exact same [`SettlementAndPacker`] as BlockScan & all 5 Swap Backrun modes!
#[allow(clippy::too_many_arguments)]
pub fn evaluate_claim_opportunity(
    input: &ClaimOpportunityInput,
    snapshot: &BlockSnapshot,
    registry: &AdapterRegistry,
    revm_core: &RevmCoreInner,
    settlement_packer: &SettlementAndPacker,
    settlement_ctx: &SettlementExecutionContext,
    clock: &dyn RuntimeClock,
) -> Result<ClaimSizingOutcome, String> {
    // 1. R-21 pre-flight cancellation / deadline check.
    if settlement_ctx.is_cancelled_or_expired(clock) {
        return Ok(ClaimSizingOutcome {
            claim_id: input.claim_id.clone(),
            proof_verified: false,
            conservation_verified: false,
            cancelled: true,
            exit_edges_scanned: 0,
            evaluated_candidates: Vec::new(),
            settlement: None,
            rejection_reason: Some("cancelled_or_deadline_expired".to_string()),
        });
    }

    // 2. R-12 strict separation check before touching EVM state.
    assert_r3a_overrides_clean(
        &settlement_ctx.base_r3a_overrides,
        settlement_ctx.owner_address,
        &settlement_ctx.forbidden_r2_harness_addresses,
    )?;

    // 3. Mandatory P0-19 declarative Claim proof verification (native ETH proof fails closed!).
    let executor_hex = format!("{:#x}", settlement_ctx.executor_address);
    let quoted_surplus_bi = u256_to_bigint(input.proof.quoted_surplus);
    let rounding_bi = u256_to_bigint(input.proof.rounding_raw_units);
    if let Err(err) = verify_declarative_claim_proof(
        &input.proof.request,
        &input.proof.result,
        &input.proof.source,
        &input.proof.token_out,
        &input.proof.other_tokens,
        &executor_hex,
        &quoted_surplus_bi,
        &rounding_bi,
        input.proof.allow_sibling_positive_inflow,
    ) {
        return Ok(ClaimSizingOutcome {
            claim_id: input.claim_id.clone(),
            proof_verified: false,
            conservation_verified: false,
            cancelled: false,
            exit_edges_scanned: 0,
            evaluated_candidates: Vec::new(),
            settlement: None,
            rejection_reason: Some(err),
        });
    }

    // 4. Mandatory 3-way numeric Claim conservation check (`P0-10`):
    //    independently extract REVM `actual_claimed_delta` from `input.proof.result.effects`
    //    (NEVER blindly trust `input.surplus_amount` alone!) and verify conservation across ALL 3:
    //    (a) protocol `natural_surplus` vs REVM `actual_claimed_delta`,
    //    (b) protocol `natural_surplus` vs `quoted_surplus`,
    //    (c) REVM `actual_claimed_delta` vs `input.surplus_amount` (cannot overstate surplus).
    let actual_claimed_delta =
        match extract_revm_actual_claimed_delta(&input.proof, settlement_ctx.executor_address) {
            Ok(delta) => delta,
            Err(err) => {
                return Ok(ClaimSizingOutcome {
                    claim_id: input.claim_id.clone(),
                    proof_verified: true,
                    conservation_verified: false,
                    cancelled: false,
                    exit_edges_scanned: 0,
                    evaluated_candidates: Vec::new(),
                    settlement: None,
                    rejection_reason: Some(err),
                });
            }
        };

    if let Err(err) = evaluate_claim_conservation(
        input.proof.natural_surplus,
        actual_claimed_delta,
        input.proof.rounding_raw_units,
    )
    .and_then(|()| {
        evaluate_claim_conservation(
            input.proof.natural_surplus,
            input.proof.quoted_surplus,
            input.proof.rounding_raw_units,
        )
    })
    .and_then(|()| {
        evaluate_claim_conservation(
            actual_claimed_delta,
            input.surplus_amount,
            input.proof.rounding_raw_units,
        )
    }) {
        return Ok(ClaimSizingOutcome {
            claim_id: input.claim_id.clone(),
            proof_verified: true,
            conservation_verified: false,
            cancelled: false,
            exit_edges_scanned: 0,
            evaluated_candidates: Vec::new(),
            settlement: None,
            rejection_reason: Some(err),
        });
    }

    // 5. Read exit edges & valuations directly from shared canonical `BlockSnapshot`!
    let exit_edges =
        exit_edges_from_block_snapshot(snapshot, input.extra_disabled_edge_ids.as_ref());
    let exit_edges_scanned = exit_edges.len();
    let claim_token_hex = format!("{:#x}", input.claim_token);
    let surplus_bi = u256_to_bigint(input.surplus_amount);

    let candidates = select_claim_exit_paths(
        &claim_token_hex,
        &surplus_bi,
        &input.settlement_tokens,
        &exit_edges,
        input.configured_bribe_mode,
        input.max_exit_candidates.max(1),
        |tok, amt| value_token_in_weth_from_block_snapshot(snapshot, tok, amt),
    );

    if candidates.is_empty() {
        return Ok(ClaimSizingOutcome {
            claim_id: input.claim_id.clone(),
            proof_verified: true,
            conservation_verified: true,
            cancelled: false,
            exit_edges_scanned,
            evaluated_candidates: Vec::new(),
            settlement: None,
            rejection_reason: Some("no_claim_exit_paths".to_string()),
        });
    }

    // 6. Compile via shared `mev_botvm::compile_plan` (`build_claim_exit_plan`) & simulate on REVM.
    let mut evaluated_candidates = Vec::with_capacity(candidates.len());
    let mut settlement_inputs = Vec::new();
    let tol_bi = u256_to_bigint(input.quote_tolerance_raw_units);
    let one_bi = BigInt::from(1u8);

    for (idx, cand) in candidates.into_iter().enumerate() {
        if settlement_ctx.is_cancelled_or_expired(clock) {
            return Ok(ClaimSizingOutcome {
                claim_id: input.claim_id.clone(),
                proof_verified: true,
                conservation_verified: true,
                cancelled: true,
                exit_edges_scanned,
                evaluated_candidates,
                settlement: None,
                rejection_reason: Some("cancelled_or_deadline_expired".to_string()),
            });
        }

        let Some(settlement_addr) = parse_address_hex(&cand.settlement_token) else {
            continue;
        };

        let mut exit_legs = Vec::with_capacity(cand.exit_edge_ids.len());
        let mut all_legs_available = true;
        for eid in &cand.exit_edge_ids {
            if let Some(leg) = input.compiled_exit_legs_by_edge_id.get(eid) {
                exit_legs.push(leg.clone());
            } else {
                all_legs_available = false;
                break;
            }
        }
        if !all_legs_available {
            continue;
        }

        let Some(built) = build_claim_exit_plan(
            &input.claim_action_adapter_id,
            &input.claim_target,
            &input.claim_program_hex,
            &claim_token_hex,
            cand.clone(),
            &exit_legs,
            &executor_hex,
            Some(&one_bi),
            Some(&tol_bi),
            input.prefer_raw_entry,
            registry,
        ) else {
            continue;
        };

        let pre_slot = input
            .pre_balance_slot_by_token
            .get(&settlement_addr)
            .copied();
        let ver = settlement_packer.verify_calldata_on_revm(
            revm_core,
            settlement_ctx,
            &built.calldata,
            settlement_addr,
            pre_slot,
            input.simulation_gas_limit,
            clock,
        );
        let ver = match ver {
            Ok(v) => v,
            Err(e) if e == "cancelled_or_deadline_expired" => {
                return Ok(ClaimSizingOutcome {
                    claim_id: input.claim_id.clone(),
                    proof_verified: true,
                    conservation_verified: true,
                    cancelled: true,
                    exit_edges_scanned,
                    evaluated_candidates,
                    settlement: None,
                    rejection_reason: Some(e),
                });
            }
            Err(e) => {
                evaluated_candidates.push(ClaimExitCandidateEval {
                    candidate: built.candidate,
                    settlement_token_address: settlement_addr,
                    compiled_calldata_hex: built.calldata,
                    sim_ok: false,
                    sim_gross_profit_raw: U256::ZERO,
                    sim_gross_profit_weth: U256::ZERO,
                    sim_gas_used: 0,
                    sim_pre_balance: U256::ZERO,
                    sim_error: Some(e),
                });
                continue;
            }
        };

        let gross_weth = if ver.ok && !ver.gross_profit_wei.is_zero() {
            if settlement_addr == WETH_ADDRESS {
                ver.gross_profit_wei
            } else {
                let raw_bi = u256_to_bigint(ver.gross_profit_wei);
                value_token_in_weth_from_block_snapshot(
                    snapshot,
                    &built.candidate.settlement_token,
                    &raw_bi,
                )
                .and_then(|v| bigint_to_u256_checked(&v))
                .unwrap_or(U256::ZERO)
            }
        } else {
            U256::ZERO
        };

        if ver.ok && !gross_weth.is_zero() {
            let mut conflict_resources = input.claim_conflict_resources.clone();
            for eid in &built.candidate.exit_edge_ids {
                if let Some(&edge_idx) = snapshot.static_topology.edge_index_by_id.get(eid) {
                    let rec = &snapshot.static_topology.edges[edge_idx];
                    if !rec.instance_key.is_empty() {
                        conflict_resources.push(rec.instance_key.to_ascii_lowercase());
                    }
                    for cr in &rec.conflict_resources {
                        if !cr.is_empty() {
                            conflict_resources.push(cr.to_ascii_lowercase());
                        }
                    }
                }
            }
            conflict_resources.sort();
            conflict_resources.dedup();

            let mut edge_ids = vec![format!("claim:{}", input.claim_id)];
            edge_ids.extend(built.candidate.exit_edge_ids.iter().cloned());

            settlement_inputs.push(SettlementCandidateInput {
                cycle_index: u32::try_from(idx).unwrap_or(0),
                edge_ids,
                profit_token: settlement_addr,
                amount_in_raw: U256::ZERO, // zero-flash claim
                gross_profit_weth: gross_weth,
                simulated_profit_weth: Some(gross_weth),
                raw_swap_gas_used: ver.gas_used,
                pre_refund_inner_gas_used: None,
                standalone_tx_gas_measured: true,
                pre_weth_balance: (settlement_addr == WETH_ADDRESS).then_some(ver.pre_balance),
                pre_balance_slot: pre_slot,
                execute_calldata_hex: built.calldata.clone(),
                conflict_resources,
                prop_amm_legs: Vec::new(),
                flashloan_borrow: None,
                dependencies: input.dependencies.clone(),
            });
        }

        evaluated_candidates.push(ClaimExitCandidateEval {
            candidate: built.candidate,
            settlement_token_address: settlement_addr,
            compiled_calldata_hex: built.calldata,
            sim_ok: ver.ok,
            sim_gross_profit_raw: ver.gross_profit_wei,
            sim_gross_profit_weth: gross_weth,
            sim_gas_used: ver.gas_used,
            sim_pre_balance: ver.pre_balance,
            sim_error: ver.evm_error,
        });
    }

    if settlement_inputs.is_empty() {
        return Ok(ClaimSizingOutcome {
            claim_id: input.claim_id.clone(),
            proof_verified: true,
            conservation_verified: true,
            cancelled: false,
            exit_edges_scanned,
            evaluated_candidates,
            settlement: None,
            rejection_reason: Some("no_profitable_simulated_claim_exit".to_string()),
        });
    }

    // 7. Settle through the EXACT SAME `SettlementAndPacker` -> canonical `WaveCandidate`!
    let settlement = settlement_packer.settle_and_pack_wave(
        Some(revm_core),
        settlement_ctx,
        &settlement_inputs,
        clock,
    )?;
    let cancelled = settlement.cancelled;
    let rejection_reason = if settlement.winner.is_some() {
        None
    } else {
        settlement.rejected_reason.clone()
    };

    Ok(ClaimSizingOutcome {
        claim_id: input.claim_id.clone(),
        proof_verified: true,
        conservation_verified: true,
        cancelled,
        exit_edges_scanned,
        evaluated_candidates,
        settlement: Some(settlement),
        rejection_reason,
    })
}

/// Strict P0-10 entry point enforcing an explicit [`VerifiedThreeWayClaimProof`] alongside
/// [`evaluate_claim_opportunity`]: rejects any candidate where `natural_surplus_source_verified`
/// is `false`, `actual_claimed_simulated_on_revm` is `false`, or any of the 3 independently
/// measured quantities disagree with `input.proof` / REVM `ObservedEffects`.
#[allow(clippy::too_many_arguments)]
pub fn evaluate_claim_opportunity_verified(
    input: &ClaimOpportunityInput,
    three_way_proof: &VerifiedThreeWayClaimProof,
    snapshot: &BlockSnapshot,
    registry: &AdapterRegistry,
    revm_core: &RevmCoreInner,
    settlement_packer: &SettlementAndPacker,
    settlement_ctx: &SettlementExecutionContext,
    clock: &dyn RuntimeClock,
) -> Result<ClaimSizingOutcome, String> {
    if let Err(err) = verify_three_way_claim_conservation(three_way_proof) {
        return Ok(ClaimSizingOutcome {
            claim_id: input.claim_id.clone(),
            proof_verified: false,
            conservation_verified: false,
            cancelled: false,
            exit_edges_scanned: 0,
            evaluated_candidates: Vec::new(),
            settlement: None,
            rejection_reason: Some(err),
        });
    }
    if three_way_proof.natural_surplus_amount != input.proof.natural_surplus
        || three_way_proof.quoted_claimable_amount != input.proof.quoted_surplus
    {
        return Ok(ClaimSizingOutcome {
            claim_id: input.claim_id.clone(),
            proof_verified: false,
            conservation_verified: false,
            cancelled: false,
            exit_edges_scanned: 0,
            evaluated_candidates: Vec::new(),
            settlement: None,
            rejection_reason: Some(
                "claim_p0_10: three_way_proof natural/quoted amounts disagree with ClaimProofVerificationInput"
                    .to_string(),
            ),
        });
    }
    let revm_delta =
        match extract_revm_actual_claimed_delta(&input.proof, settlement_ctx.executor_address) {
            Ok(d) => d,
            Err(err) => {
                return Ok(ClaimSizingOutcome {
                    claim_id: input.claim_id.clone(),
                    proof_verified: false,
                    conservation_verified: false,
                    cancelled: false,
                    exit_edges_scanned: 0,
                    evaluated_candidates: Vec::new(),
                    settlement: None,
                    rejection_reason: Some(err),
                });
            }
        };
    if three_way_proof.actual_claimed_delta != revm_delta {
        return Ok(ClaimSizingOutcome {
            claim_id: input.claim_id.clone(),
            proof_verified: false,
            conservation_verified: false,
            cancelled: false,
            exit_edges_scanned: 0,
            evaluated_candidates: Vec::new(),
            settlement: None,
            rejection_reason: Some(format!(
                "claim_p0_10: three_way_proof actual_claimed_delta ({}) != REVM observed delta ({revm_delta})",
                three_way_proof.actual_claimed_delta
            )),
        });
    }
    evaluate_claim_opportunity(
        input,
        snapshot,
        registry,
        revm_core,
        settlement_packer,
        settlement_ctx,
        clock,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn p0_10_three_way_claim_conservation_rejects_self_comparison_and_mismatch() {
        // 1. Unverified natural_surplus_source_verified == false MUST fail closed.
        let unverified_source = VerifiedThreeWayClaimProof {
            natural_surplus_amount: U256::from(100u64),
            natural_surplus_source_verified: false,
            natural_surplus_source_label: "v2-skim:balanceOf-reserve".to_string(),
            quoted_claimable_amount: U256::from(100u64),
            actual_claimed_delta: U256::from(100u64),
            actual_claimed_simulated_on_revm: true,
            rounding_raw_units: U256::from(2u64),
        };
        assert!(verify_three_way_claim_conservation(&unverified_source)
            .expect_err("unverified natural source must fail")
            .contains("natural_surplus_source_verified"));

        // 2. Unsimulated actual_claimed_delta MUST fail closed.
        let unsimulated_actual = VerifiedThreeWayClaimProof {
            natural_surplus_amount: U256::from(100u64),
            natural_surplus_source_verified: true,
            natural_surplus_source_label: "v2-skim:balanceOf-reserve".to_string(),
            quoted_claimable_amount: U256::from(100u64),
            actual_claimed_delta: U256::from(100u64),
            actual_claimed_simulated_on_revm: false,
            rounding_raw_units: U256::from(2u64),
        };
        assert!(verify_three_way_claim_conservation(&unsimulated_actual)
            .expect_err("unsimulated REVM delta must fail")
            .contains("independently simulated on REVM"));

        // 3. Astra exact counterexample: natural_surplus=100, quoted=90, actual=90 (tol=2) MUST FAIL!
        let short_claim = VerifiedThreeWayClaimProof {
            natural_surplus_amount: U256::from(100u64),
            natural_surplus_source_verified: true,
            natural_surplus_source_label: "v2-skim:balanceOf-reserve".to_string(),
            quoted_claimable_amount: U256::from(90u64),
            actual_claimed_delta: U256::from(90u64),
            actual_claimed_simulated_on_revm: true,
            rounding_raw_units: U256::from(2u64),
        };
        assert!(verify_three_way_claim_conservation(&short_claim)
            .expect_err("100 natural vs 90 claimed must fail conservation")
            .contains("conservation mismatch"));

        // 4. Independent 3-way verified values within rounding tolerance MUST PASS!
        let valid = VerifiedThreeWayClaimProof {
            natural_surplus_amount: U256::from(100u64),
            natural_surplus_source_verified: true,
            natural_surplus_source_label: "v2-skim:balanceOf-reserve".to_string(),
            quoted_claimable_amount: U256::from(99u64),
            actual_claimed_delta: U256::from(99u64),
            actual_claimed_simulated_on_revm: true,
            rounding_raw_units: U256::from(2u64),
        };
        assert!(verify_three_way_claim_conservation(&valid).is_ok());
    }
}
