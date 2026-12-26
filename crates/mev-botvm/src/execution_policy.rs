//! Execution leg optimization policy, formal `ExecutionLegSession` contract, effective input
//! path policy, and production leg compiler.
//! Ports `listener/src/searcher/execution/{execution-leg-policy,execution-leg-session,
//! production-leg-compiler}.ts` and `listener/src/searcher/effective-input-path-policy.ts`.

#![forbid(unsafe_code)]

use crate::constants::ZERO_ADDR_LOWER;
use crate::v4_dynamic_compiler::LegInputMode;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

pub const DEFAULT_EFFECTIVE_INPUT_PATH_HOPS: usize = 4;

/// Compilation purpose separating standalone quote probes from enclosing BotVM flows.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ExecutionLegPurpose {
    QuoteProbe,
    ExecutionFlow,
    AcceptanceProgramVerify,
}

impl ExecutionLegPurpose {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "quote-probe" => Ok(Self::QuoteProbe),
            "execution-flow" => Ok(Self::ExecutionFlow),
            "acceptance-program-verify" => Ok(Self::AcceptanceProgramVerify),
            _ => Err(format!(
                "unknown execution leg purpose: {raw} (expected one of quote-probe | execution-flow | acceptance-program-verify)"
            )),
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::QuoteProbe => "quote-probe",
            Self::ExecutionFlow => "execution-flow",
            Self::AcceptanceProgramVerify => "acceptance-program-verify",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExecutionLegPurposeRule {
    pub purpose: ExecutionLegPurpose,
    pub streamline_exact_clear_approval_non_credit: bool,
    pub streamline_exact_clear_approval_credit: bool,
    pub persistent_ensure_allowance_non_credit: bool,
    pub persistent_ensure_allowance_credit: bool,
    pub elide_enclosing_flow_boundary_checks_non_credit: bool,
    pub elide_enclosing_flow_boundary_checks_credit: bool,
}

pub const QUOTE_PROBE_RULE: ExecutionLegPurposeRule = ExecutionLegPurposeRule {
    purpose: ExecutionLegPurpose::QuoteProbe,
    streamline_exact_clear_approval_non_credit: true,
    streamline_exact_clear_approval_credit: false,
    persistent_ensure_allowance_non_credit: false,
    persistent_ensure_allowance_credit: false,
    elide_enclosing_flow_boundary_checks_non_credit: false,
    elide_enclosing_flow_boundary_checks_credit: false,
};

pub const EXECUTION_FLOW_RULE: ExecutionLegPurposeRule = ExecutionLegPurposeRule {
    purpose: ExecutionLegPurpose::ExecutionFlow,
    streamline_exact_clear_approval_non_credit: true,
    streamline_exact_clear_approval_credit: true,
    persistent_ensure_allowance_non_credit: true,
    persistent_ensure_allowance_credit: true,
    elide_enclosing_flow_boundary_checks_non_credit: true,
    elide_enclosing_flow_boundary_checks_credit: false,
};

pub const ACCEPTANCE_PROGRAM_VERIFY_RULE: ExecutionLegPurposeRule = ExecutionLegPurposeRule {
    purpose: ExecutionLegPurpose::AcceptanceProgramVerify,
    ..EXECUTION_FLOW_RULE
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveCandidateExecutionOptimization {
    pub streamline_exact_clear_approval: bool,
    pub persistent_ensure_allowance: bool,
    pub elide_enclosing_flow_boundary_checks: bool,
    pub folded_static_call_results: BTreeMap<String, String>,
}

pub fn rule_for_purpose(purpose: ExecutionLegPurpose) -> ExecutionLegPurposeRule {
    match purpose {
        ExecutionLegPurpose::QuoteProbe => QUOTE_PROBE_RULE,
        ExecutionLegPurpose::ExecutionFlow => EXECUTION_FLOW_RULE,
        ExecutionLegPurpose::AcceptanceProgramVerify => ACCEPTANCE_PROGRAM_VERIFY_RULE,
    }
}

pub fn resolve_execution_leg_optimization_with_rule(
    rule: ExecutionLegPurposeRule,
    is_credit: bool,
    folded_static_call_results: Option<&BTreeMap<String, String>>,
) -> Result<Option<LiveCandidateExecutionOptimization>, String> {
    if rule.elide_enclosing_flow_boundary_checks_credit {
        return Err(
            "credit execution legs may never elide enclosing flow boundary checks".to_string(),
        );
    }
    if rule.purpose == ExecutionLegPurpose::QuoteProbe
        && (rule.persistent_ensure_allowance_non_credit
            || rule.persistent_ensure_allowance_credit
            || rule.elide_enclosing_flow_boundary_checks_non_credit)
    {
        return Err(
            "quote-probe purpose may never enable persistentEnsureAllowance or elideEnclosingFlowBoundaryChecks"
                .to_string(),
        );
    }
    let streamline = if is_credit {
        rule.streamline_exact_clear_approval_credit
    } else {
        rule.streamline_exact_clear_approval_non_credit
    };
    let persistent = if is_credit {
        rule.persistent_ensure_allowance_credit
    } else {
        rule.persistent_ensure_allowance_non_credit
    };
    let elide_boundary = if is_credit {
        false
    } else {
        rule.elide_enclosing_flow_boundary_checks_non_credit
    };
    let folded = folded_static_call_results
        .filter(|m| !m.is_empty())
        .cloned()
        .unwrap_or_default();
    if !streamline && !persistent && !elide_boundary && folded.is_empty() {
        return Ok(None);
    }
    Ok(Some(LiveCandidateExecutionOptimization {
        streamline_exact_clear_approval: streamline,
        persistent_ensure_allowance: persistent,
        elide_enclosing_flow_boundary_checks: elide_boundary,
        folded_static_call_results: folded,
    }))
}

pub fn resolve_execution_leg_optimization(
    purpose: ExecutionLegPurpose,
    is_credit: bool,
    folded_static_call_results: Option<&BTreeMap<String, String>>,
) -> Result<Option<LiveCandidateExecutionOptimization>, String> {
    resolve_execution_leg_optimization_with_rule(
        rule_for_purpose(purpose),
        is_credit,
        folded_static_call_results,
    )
}

/// Branded runtime leg issued exclusively by formal execution authority (`execution-flow`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompiledExecutionLeg {
    pub token_in: String,
    pub token_out: String,
    pub program: Vec<u8>,
    pub program_hex: String,
    pub input_mode: Option<LegInputMode>,
    pub variant_id: Option<String>,
    pub is_dynamic_signed: bool,
    pub used_rate_fallback: bool,
}

impl CompiledExecutionLeg {
    pub fn leg_version_tag(&self, edge_id: &str) -> String {
        let digest = hex::encode(Sha256::digest(self.program_hex.as_bytes()));
        let short = &digest[..12];
        let variant = self.variant_id.as_deref().unwrap_or("default");
        format!("{edge_id}:{variant}:{short}")
    }
}

/// Formal execution leg session trait (`execution-leg-policy.ts` + `execution-leg-session.ts`).
pub trait ExecutionLegSession: Send + Sync {
    fn executor(&self) -> &str;
    fn is_prepared(&self, edge_id: &str) -> bool;
    fn prepare_edges(&self, edge_ids: &[String]) -> Result<usize, String>;
    fn execution_variant_ids(&self, edge_id: &str) -> Vec<String>;
    fn compile_execution_leg(
        &self,
        edge_id: &str,
        executor: &str,
        variant_id: Option<&str>,
    ) -> Option<CompiledExecutionLeg>;
}

/// Effective input path policy (`effective-input-path-policy.ts`).
pub fn effective_input_path_hops(value: Option<usize>) -> usize {
    value.unwrap_or(DEFAULT_EFFECTIVE_INPUT_PATH_HOPS)
}

pub fn resolve_effective_input_path_hops(raw_env: Option<&str>) -> Result<usize, String> {
    let Some(val) = raw_env else {
        return Ok(DEFAULT_EFFECTIVE_INPUT_PATH_HOPS);
    };
    if val.is_empty()
        || !val.bytes().all(|b| b.is_ascii_digit())
        || (val.len() > 1 && val.starts_with('0'))
    {
        return Err(
            "SEARCHER_EFFECTIVE_MAX_INPUT_PATH_HOPS must be a nonnegative integer".to_string(),
        );
    }
    val.parse::<usize>()
        .map_err(|_| "invalid effective input path hops".to_string())
}

pub fn normalize_effective_entry_tokens<'a>(
    entry_tokens: Option<impl IntoIterator<Item = &'a str>>,
    weth: &str,
) -> Option<Vec<String>> {
    let iter = entry_tokens?;
    let w = weth.to_ascii_lowercase();
    let mut set = BTreeSet::<String>::new();
    for t in iter {
        let low = t.to_ascii_lowercase();
        if !low.is_empty() && low != w {
            set.insert(low);
        }
    }
    if set.is_empty() {
        return None;
    }
    if w != ZERO_ADDR_LOWER {
        set.insert(ZERO_ADDR_LOWER.to_string());
    }
    Some(set.into_iter().collect())
}

pub fn has_preparatory_flash_seed(
    path: &[(String, String)],
    weth: &str,
    entry_tokens: Option<&BTreeSet<String>>,
) -> bool {
    let Some(entries) = entry_tokens else {
        return false;
    };
    if entries.is_empty() || path.is_empty() {
        return false;
    }
    let w = weth.to_ascii_lowercase();
    let (ref first_in, ref first_out) = path[0];
    let out_low = first_out.to_ascii_lowercase();
    first_in.to_ascii_lowercase() == w
        && out_low != w
        && (out_low == ZERO_ADDR_LOWER || entries.contains(&out_low))
}

pub fn formal_input_path_hops(
    path: &[(String, String)],
    weth: &str,
    entry_tokens: Option<&BTreeSet<String>>,
) -> usize {
    if has_preparatory_flash_seed(path, weth, entry_tokens) {
        path.len().saturating_sub(1)
    } else {
        path.len()
    }
}
