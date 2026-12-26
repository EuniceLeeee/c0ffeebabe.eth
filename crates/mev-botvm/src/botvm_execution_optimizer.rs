//! Gas-optimized BotVM v3 static lowering orchestrator and warm-allowance / static-call cache helpers.
//! Ports `listener/src/shared/executor/botvm-execution-optimizer.ts` using injected `RuntimeClock`.

#![forbid(unsafe_code)]

use crate::botvm_executor::{
    build_execute_calldata, build_raw_execute_calldata, can_use_raw_execute_calldata,
};
use crate::constants::WARM_ALLOWANCE_THRESHOLD;
use crate::encoder::{address_to_bytes, bytes_to_hex, supports_botvm_v3_fast_opcodes};
use crate::static_lowering::{
    collect_needed_plan_static_calls, collect_plan_allowance_pairs, compress_direct_script_for_v3,
    lower_call_tree_to_direct_script, lower_resolved_plan_to_direct_script,
    try_bypass_morpho_via_first_hop_flash_swap, BotVmCallTraceFrame, LowerPlanRequest,
    LoweringPlanNode, PlanStaticCallSpec, StaticLoweringSimLog,
};
use alloy_primitives::U256;
use mev_contracts::RuntimeClock;
use num_bigint::BigInt;
use std::collections::{BTreeMap, BTreeSet};

const MAX_IMMUTABLE_STATIC_CACHE: usize = 4096;
const MAX_BLOCK_STATIC_CACHE: usize = 512;
const ERC20_ALLOWANCE_SELECTOR: [u8; 4] = [0xdd, 0x62, 0xed, 0x3e];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BotVmExecutionEntry {
    Raw,
    Abi,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoweredBotVmCandidate {
    pub script: Vec<u8>,
    pub script_hex: String,
    pub execute_calldata_hex: String,
    pub execution_entry: BotVmExecutionEntry,
    pub label: String,
    pub bypassed_morpho: bool,
    pub used_v3_opcodes: bool,
}

fn encode_erc20_allowance_calldata(owner: &str, spender: &str) -> Result<String, String> {
    let owner_b = address_to_bytes(owner)?;
    let spender_b = address_to_bytes(spender)?;
    let mut out = vec![0u8; 68];
    out[0..4].copy_from_slice(&ERC20_ALLOWANCE_SELECTOR);
    out[16..36].copy_from_slice(&owner_b);
    out[48..68].copy_from_slice(&spender_b);
    Ok(bytes_to_hex(&out))
}

fn parse_u256_word_hex(raw_hex: &str) -> Option<U256> {
    let body = raw_hex
        .strip_prefix("0x")
        .or_else(|| raw_hex.strip_prefix("0X"))?;
    if body.len() != 64 || !body.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    U256::from_str_radix(body, 16).ok()
}

/// Lazily verifies & caches warm `>= MaxUint256 / 2` ERC-20 allowances for `(executor, spender)`
/// pairs referenced in `plan_root`. Fail-closed on read errors or expired `RuntimeClock` deadline.
pub fn warm_plan_allowances<FRead>(
    plan_root: &LoweringPlanNode,
    executor: &str,
    warm_allowance_cache: &mut BTreeSet<String>,
    clock: &dyn RuntimeClock,
    deadline_at_ms: Option<u64>,
    aborted: bool,
    mut read_allowance: FRead,
) -> usize
where
    FRead: FnMut(&str, &str) -> Option<String>,
{
    let pairs = collect_plan_allowance_pairs(plan_root);
    let unseen: Vec<_> = pairs
        .into_iter()
        .filter(|pair| !warm_allowance_cache.contains(&format!("{}:{}", pair.token, pair.spender)))
        .collect();
    if unseen.is_empty() || aborted {
        return 0;
    }
    if deadline_at_ms.is_some_and(|dl| clock.now_unix_ms() >= dl) {
        return 0;
    }

    let mut added = 0usize;
    for pair in unseen {
        if deadline_at_ms.is_some_and(|dl| clock.now_unix_ms() >= dl) {
            break;
        }
        let Ok(call_data) = encode_erc20_allowance_calldata(executor, &pair.spender) else {
            continue;
        };
        if let Some(raw_hex) = read_allowance(&pair.token, &call_data) {
            if let Some(val) = parse_u256_word_hex(&raw_hex) {
                if val >= WARM_ALLOWANCE_THRESHOLD
                    && warm_allowance_cache.insert(format!("{}:{}", pair.token, pair.spender))
                {
                    added += 1;
                }
            }
        }
    }
    added
}

/// Lazily resolves & caches zero-patch `STATICCALL`s needed by Tier-1 symbolic lowering.
/// Fail-closed: any failed/malformed read leaves that entry unresolved so Tier-1 falls back to `0x0e`.
#[allow(clippy::too_many_arguments)]
pub fn warm_plan_static_calls<FRead>(
    root: &LoweringPlanNode,
    executor: &str,
    net_profit: &BigInt,
    logs: &[StaticLoweringSimLog],
    warm_allowances: Option<&BTreeSet<String>>,
    block_key: &str,
    immutable_cache: &mut BTreeMap<String, String>,
    block_cache: &mut BTreeMap<String, String>,
    clock: &dyn RuntimeClock,
    deadline_at_ms: Option<u64>,
    aborted: bool,
    mut read_static_call: FRead,
) -> Option<BTreeMap<String, String>>
where
    FRead: FnMut(&str, &str) -> Option<String>,
{
    let needed: Vec<PlanStaticCallSpec> =
        collect_needed_plan_static_calls(root, executor, net_profit, logs, warm_allowances, None);
    if needed.is_empty() {
        return None;
    }

    let mut resolved = BTreeMap::new();
    let mut to_fetch = Vec::new();
    for spec in needed {
        let base_key = format!("{}:{}", spec.target, spec.data);
        if spec.immutable {
            if let Some(hit) = immutable_cache.get(&base_key) {
                resolved.insert(base_key, hit.clone());
                continue;
            }
        } else {
            let bkey = format!("{block_key}:{base_key}");
            if let Some(hit) = block_cache.get(&bkey) {
                resolved.insert(base_key, hit.clone());
                continue;
            }
        }
        to_fetch.push(spec);
    }

    if !to_fetch.is_empty() && !aborted && !deadline_at_ms.is_some_and(|dl| clock.now_unix_ms() >= dl)
    {
        for spec in to_fetch {
            if deadline_at_ms.is_some_and(|dl| clock.now_unix_ms() >= dl) {
                break;
            }
            if let Some(raw_hex) = read_static_call(&spec.target, &spec.data) {
                let is_valid_word_hex = raw_hex
                    .strip_prefix("0x")
                    .or_else(|| raw_hex.strip_prefix("0X"))
                    .is_some_and(|b| {
                        b.len() >= 64
                            && b.len().is_multiple_of(2)
                            && b.bytes().all(|c| c.is_ascii_hexdigit())
                    });
                if is_valid_word_hex {
                    let norm = raw_hex.to_ascii_lowercase();
                    let base_key = format!("{}:{}", spec.target, spec.data);
                    resolved.insert(base_key.clone(), norm.clone());
                    if spec.immutable {
                        if immutable_cache.len() >= MAX_IMMUTABLE_STATIC_CACHE {
                            immutable_cache.clear();
                        }
                        immutable_cache.insert(base_key, norm);
                    } else {
                        if block_cache.len() >= MAX_BLOCK_STATIC_CACHE {
                            block_cache.clear();
                        }
                        block_cache.insert(format!("{block_key}:{base_key}"), norm);
                    }
                }
            }
        }
    }

    (!resolved.is_empty()).then_some(resolved)
}

pub struct BuildLoweredCandidatesInput<'a> {
    pub root: &'a LoweringPlanNode,
    pub compiled_root_script: &'a [u8],
    pub executor: &'a str,
    pub net_profit: &'a BigInt,
    pub logs: &'a [StaticLoweringSimLog],
    pub warm_allowances: Option<&'a BTreeSet<String>>,
    pub resolved_static_calls: Option<&'a BTreeMap<String, String>>,
    pub pre_profit_token_balance: Option<&'a BigInt>,
    pub effective_executor_code: Option<&'a str>,
    pub prefer_raw_entry: bool,
    pub allow_tier2_call_tree: bool,
}

/// Builds ordered BotVM v3 gas-optimized direct-script candidates from a verified execution.
pub fn build_lowered_botvm_candidates<FTrace>(
    input: &BuildLoweredCandidatesInput<'_>,
    mut fetch_call_trace: FTrace,
) -> Vec<LoweredBotVmCandidate>
where
    FTrace: FnMut() -> Option<BotVmCallTraceFrame>,
{
    let symbolic = lower_resolved_plan_to_direct_script(&LowerPlanRequest {
        root: input.root,
        compiled_root_script: input.compiled_root_script,
        executor: input.executor,
        net_profit: input.net_profit,
        logs: input.logs,
        warm_allowances: input.warm_allowances,
        resolved_static_calls: input.resolved_static_calls,
        pre_profit_token_balance: input.pre_profit_token_balance,
    });

    let mut chosen_script: Option<Vec<u8>> = symbolic.as_ref().map(|s| s.script.clone());
    let mut mode_label = match &symbolic {
        Some(s) => format!("symbolic({}/{})", s.lowered_legs, s.lowered_legs + s.fallback_legs),
        None => "none".to_string(),
    };

    if input.allow_tier2_call_tree
        && input.root.adapter_id != "runtime-claim-exit-flow"
        && symbolic.as_ref().is_none_or(|s| s.fallback_legs > 0)
    {
        if let Some(trace) = fetch_call_trace() {
            if let Some(traced) =
                lower_call_tree_to_direct_script(&trace, input.executor, input.warm_allowances)
            {
                if chosen_script
                    .as_ref()
                    .is_none_or(|c| traced.script.len() < c.len())
                {
                    mode_label =
                        format!("call-tree({}c/{}cb)", traced.call_count, traced.callback_count);
                    chosen_script = Some(traced.script);
                }
            }
        }
    }

    let Some(chosen) = chosen_script else {
        return Vec::new();
    };
    if chosen.len() >= input.compiled_root_script.len() {
        return Vec::new();
    }

    let use_v3_opcodes = supports_botvm_v3_fast_opcodes(input.effective_executor_code);
    let mut candidates = Vec::with_capacity(2);
    let mut push_candidate = |script: Vec<u8>, label: String, bypassed_morpho: bool| {
        if script.len() >= input.compiled_root_script.len() {
            return;
        }
        let use_raw = input.prefer_raw_entry && can_use_raw_execute_calldata(&script);
        let execute_calldata_hex = if use_raw {
            match build_raw_execute_calldata(&script) {
                Ok(h) => h,
                Err(_) => build_execute_calldata(&script),
            }
        } else {
            build_execute_calldata(&script)
        };
        let execution_entry = if use_raw {
            BotVmExecutionEntry::Raw
        } else {
            BotVmExecutionEntry::Abi
        };
        candidates.push(LoweredBotVmCandidate {
            script_hex: bytes_to_hex(&script),
            script,
            execute_calldata_hex,
            execution_entry,
            label,
            bypassed_morpho,
            used_v3_opcodes: use_v3_opcodes,
        });
    };

    if let Some(bypassed) = try_bypass_morpho_via_first_hop_flash_swap(&chosen, input.executor) {
        let s = if use_v3_opcodes {
            compress_direct_script_for_v3(&bypassed.script)
        } else {
            bypassed.script
        };
        let v3_tag = if use_v3_opcodes { "+v3" } else { "" };
        push_candidate(
            s,
            format!("{mode_label}+{}{v3_tag}", bypassed.mode.as_str()),
            true,
        );
    }

    let base_script = if use_v3_opcodes {
        compress_direct_script_for_v3(&chosen)
    } else {
        chosen
    };
    let v3_tag = if use_v3_opcodes { "+v3" } else { "" };
    push_candidate(base_script, format!("{mode_label}{v3_tag}"), false);

    candidates
}
