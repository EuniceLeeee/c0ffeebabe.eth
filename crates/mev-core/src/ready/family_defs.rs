//! Declarative 177-family selector definitions loader for Ready topology and Touch scopes.
//!
//! Reads the authored `selector-native/selector-*-family/selector-*.json` definitions directly
//! (offline-built declarative JSON, zero runtime TS/AST parsing) and applies `activation.json`
//! / `SEARCHER_FAMILY_*_ENABLED` environment overrides fail-closed.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use alloy_primitives::Address;
use serde::{Deserialize, Serialize};

use super::canonical::{
    canonical_function_sighash_and_selector, format_addr_lower, is_hex_selector,
    parse_eth_address, selector_family_identity,
};

/// Domain of a declarative selector family (`selector-family/v2`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FamilyDomain {
    Swap,
    Protocol,
    Credit,
    Funding,
    Claim,
}

/// Resolved activation state for one selector family (`activation.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FamilyActivation {
    pub enabled: bool,
    pub default_enabled: bool,
    pub env_key: String,
}

/// Direct on-chain state monitoring contract (`SelectorDirectState`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectorDirectStateSpec {
    pub discovery_rule_hash: String,
    pub pool: String,
    pub pool_id: Option<String>,
    pub pool_namespace: Option<String>,
    pub assets: Vec<String>,
    pub watch: String,
    pub on: Vec<String>,
    pub unclassified_watch: String,
}

/// Declared physical pool event under `managerCustody` or `physicalPoolActivity`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhysicalPoolEventSpec {
    pub signature: String,
    pub indexed_pool_id: String,
}

/// Manager custody declaration (`SelectorNativeExecutionDefinition["managerCustody"]`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagerCustodySpec {
    pub manager: String,
    #[serde(default)]
    pub additional_managers: Vec<String>,
    pub erc20_transfers: String,
    #[serde(default)]
    pub ledger_events: Vec<String>,
    #[serde(default)]
    pub physical_pool_events: Vec<PhysicalPoolEventSpec>,
}

/// Declarative log-scope rule inside `touchedScopes.logScopes[].rules[]` or `assetEventRules[]`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclarativeLogScopeRuleSpec {
    pub kind: String,
    #[serde(default)]
    pub events: Vec<String>,
    #[serde(default)]
    pub topics: Vec<String>,
    pub topic_index: Option<usize>,
    pub topic_indices: Option<Vec<usize>>,
    pub allow_partial: Option<bool>,
    pub word_index: Option<usize>,
    pub data_hex_length: Option<usize>,
    pub start_hex: Option<usize>,
    pub end_hex: Option<usize>,
}

/// Declarative binding check spec inside `DeclarativeLogScopeContract`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclarativeBindingCheckSpec {
    pub lookup_selector: String,
}

/// Declarative log-scope contract inside `touchedScopes.logScopes[]`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclarativeLogScopeContractSpec {
    pub address: String,
    pub scope_kind: String,
    pub id_format: Option<String>,
    pub settlement_balance_only: Option<bool>,
    pub unknown_topic_behavior: Option<String>,
    #[serde(default)]
    pub ignore_pool_id_calldata_selectors: Vec<String>,
    pub binding_check: Option<DeclarativeBindingCheckSpec>,
    #[serde(default)]
    pub rules: Vec<DeclarativeLogScopeRuleSpec>,
}

/// Event/topic reference in `externalCallFilters`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclarativeEventTopicRefSpec {
    #[serde(default)]
    pub events: Vec<String>,
    #[serde(default)]
    pub topics: Vec<String>,
}

/// External call filters section of `touchedScopes`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalCallFiltersSpec {
    #[serde(default)]
    pub rate_conserving_vault_events: Vec<DeclarativeEventTopicRefSpec>,
    #[serde(default)]
    pub p2p_share_transfer_events: Vec<DeclarativeEventTopicRefSpec>,
}

/// Derived extra touch rule inside `touchedScopes.directActivity.derivedExtraTouches[]`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum DerivedExtraTouchSpec {
    #[serde(rename = "pool-id-address-tail")]
    PoolIdAddressTail {
        on: Vec<String>,
        assets: Vec<String>,
    },
    #[serde(rename = "pair-scoped-singletons")]
    PairScopedSingletons {
        #[serde(rename = "includePoolAddress", default)]
        include_pool_address: bool,
        #[serde(rename = "includeTokens", default)]
        include_tokens: Vec<String>,
        #[serde(rename = "zeroAddressAsNativeSentinel", default)]
        zero_address_as_native_sentinel: bool,
    },
}

/// Direct activity override inside `touchedScopes.directActivity`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectorTouchedDirectActivitySpec {
    pub on: Vec<String>,
    pub assets: Option<Vec<String>>,
    #[serde(default)]
    pub require_pool_id: bool,
    #[serde(default)]
    pub derived_extra_touches: Vec<DerivedExtraTouchSpec>,
}

/// Declarative `touchedScopes` embedded in `selector-*.json`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectorTouchedScopesSpec {
    pub format: Option<String>,
    #[serde(default)]
    pub stateless_routers: Vec<String>,
    #[serde(default)]
    pub log_scopes: Vec<DeclarativeLogScopeContractSpec>,
    #[serde(default)]
    pub asset_event_rules: Vec<DeclarativeLogScopeRuleSpec>,
    pub direct_activity: Option<SelectorTouchedDirectActivitySpec>,
    pub external_call_filters: Option<ExternalCallFiltersSpec>,
}

/// Funding metadata extracted from `domain == "funding"` definitions (`0xe0232b42`, `0x5c38449e`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FundingDefinitionMeta {
    pub callback_selector: String,
    pub assets_param_index: usize,
    pub amounts_param_index: usize,
    pub multiple_assets: bool,
    pub direct_state_provider_watch: bool,
}

/// Graph nomination metadata extracted from execution/credit family programs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GraphNominationMeta {
    pub slot_kind: String,
    pub protocol_action: Option<String>,
    pub has_legacy_execution_assets: bool,
    pub allows_native_assets: bool,
    pub credit_has_state_binding: bool,
    pub credit_pool_namespace: Option<String>,
}

/// Parsed declarative family record loaded from `selector-native/selector-*-family/selector-*.json`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelectorFamilyDef {
    pub selector: String,
    pub signature: String,
    pub canonical_sighash: String,
    pub family_id: String,
    pub action_adapter_id: String,
    pub domain: FamilyDomain,
    pub activation: FamilyActivation,
    pub direct_state: Option<SelectorDirectStateSpec>,
    pub manager_custody: Option<ManagerCustodySpec>,
    pub physical_pool_activity: Vec<PhysicalPoolEventSpec>,
    pub touched_scopes: Option<SelectorTouchedScopesSpec>,
    pub oracle_touch_stateless_routers: Vec<String>,
    pub has_capable_execution_programs: bool,
    pub has_capable_source_template: bool,
    pub graph_nomination: Option<GraphNominationMeta>,
    pub funding_meta: Option<FundingDefinitionMeta>,
}

impl SelectorFamilyDef {
    /// Exact port of `isCapableSqlExecutionLeg` (`sql-execution-selectors.ts:L7`).
    pub fn is_capable_sql_execution_leg(&self) -> bool {
        matches!(
            self.domain,
            FamilyDomain::Swap | FamilyDomain::Protocol | FamilyDomain::Credit
        ) && self.has_capable_execution_programs
    }

    /// Exact port of `isCapableSqlSourceTemplateLeg` (`sql-execution-selectors.ts:L16`).
    pub fn is_capable_sql_source_template_leg(&self) -> bool {
        self.is_capable_sql_execution_leg() && self.has_capable_source_template
    }

    /// Exact port of `isEnabledSqlExecutionLeg` (`sql-execution-selectors.ts:L28`).
    pub fn is_enabled_sql_execution_leg(&self) -> bool {
        self.activation.enabled && self.is_capable_sql_execution_leg()
    }

    /// Checks leg admission according to `admit_candidate_selectors`.
    pub fn is_admitted_sql_leg(&self, admit_candidate_selectors: bool) -> bool {
        if admit_candidate_selectors {
            self.is_capable_sql_source_template_leg()
        } else {
            self.is_enabled_sql_execution_leg()
        }
    }
}

/// Registry of all 177 declarative selector families keyed by lowercase 4-byte selector (`0x........`).
#[derive(Debug, Clone, Default)]
pub struct SelectorFamilyCatalog {
    pub by_selector: BTreeMap<String, SelectorFamilyDef>,
}

impl SelectorFamilyCatalog {
    /// Loads all `selector-*-family/selector-*.json` definitions from `selector_native_root`,
    /// applying optional `family_env` activation overrides (`"0"` or `"1"` fail-closed).
    pub fn load_from_dir(
        selector_native_root: &Path,
        family_env: Option<&BTreeMap<String, String>>,
    ) -> Result<Self, String> {
        let entries = fs::read_dir(selector_native_root).map_err(|e| {
            format!(
                "failed to read selector-native dir '{}': {e}",
                selector_native_root.display()
            )
        })?;
        let mut family_files: Vec<PathBuf> = Vec::new();
        for entry_res in entries {
            let entry = entry_res.map_err(|e| format!("read_dir entry error: {e}"))?;
            let fname = entry.file_name();
            let fname_str = fname.to_string_lossy();
            if !fname_str.starts_with("selector-") || !fname_str.ends_with("-family") {
                continue;
            }
            if !entry.path().is_dir() {
                continue;
            }
            let sel_hex = &fname_str["selector-".len()..fname_str.len() - "-family".len()];
            let json_path = entry.path().join(format!("selector-{sel_hex}.json"));
            if json_path.is_file() {
                family_files.push(json_path);
            }
        }
        family_files.sort();
        if family_files.is_empty() {
            return Err(format!(
                "no selector-*.json definitions found under '{}'",
                selector_native_root.display()
            ));
        }

        let mut by_selector = BTreeMap::new();
        for path in family_files {
            let bytes = fs::read(&path)
                .map_err(|e| format!("failed to read '{}': {e}", path.display()))?;
            let raw: serde_json::Value = serde_json::from_slice(&bytes)
                .map_err(|e| format!("invalid JSON in '{}': {e}", path.display()))?;
            let def = parse_family_def(&raw, family_env)
                .map_err(|e| format!("invalid family definition '{}': {e}", path.display()))?;
            if by_selector.insert(def.selector.clone(), def).is_some() {
                return Err(format!("duplicate selector definition in '{}'", path.display()));
            }
        }
        Ok(Self { by_selector })
    }

    pub fn get(&self, selector: &str) -> Option<&SelectorFamilyDef> {
        let low = selector.to_ascii_lowercase();
        self.by_selector.get(&low)
    }

    pub fn len(&self) -> usize {
        self.by_selector.len()
    }

    pub fn is_empty(&self) -> bool {
        self.by_selector.is_empty()
    }

    /// Returns all active (enabled) conversion selectors sorted.
    pub fn enabled_conversion_selectors(&self) -> BTreeSet<String> {
        self.by_selector
            .values()
            .filter(|d| d.is_enabled_sql_execution_leg())
            .map(|d| d.selector.clone())
            .collect()
    }
}

fn parse_family_def(
    raw: &serde_json::Value,
    family_env: Option<&BTreeMap<String, String>>,
) -> Result<SelectorFamilyDef, String> {
    let obj = raw
        .as_object()
        .ok_or_else(|| "family definition must be a JSON object".to_string())?;
    if let Some(fmt) = obj.get("format") {
        if fmt.as_str() != Some("selector-family/v2") {
            return Err(format!("unsupported selector family format: {fmt}"));
        }
    }
    let raw_selector = obj
        .get("selector")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "missing selector".to_string())?;
    if !is_hex_selector(raw_selector, true) {
        return Err(format!("invalid selector hex: {raw_selector}"));
    }
    let selector = raw_selector.to_ascii_lowercase();
    let signature = obj
        .get("signature")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "missing signature".to_string())?
        .to_string();

    let (family_id, computed_selector, canonical_sighash) =
        selector_family_identity(&signature, Some(&selector))?;
    let action_adapter_id = format!("{family_id}:call");

    let domain = match obj.get("domain").and_then(|v| v.as_str()) {
        Some("swap") | None => FamilyDomain::Swap,
        Some("protocol") => FamilyDomain::Protocol,
        Some("credit") => FamilyDomain::Credit,
        Some("funding") => FamilyDomain::Funding,
        Some("claim") => FamilyDomain::Claim,
        Some(other) => return Err(format!("unknown family domain: {other}")),
    };

    // Activation resolution (matching `selector-family-module.ts` + `activation.ts`).
    let (default_enabled, env_key) = if let Some(act_val) = obj.get("activation") {
        let act_obj = act_val
            .as_object()
            .ok_or_else(|| "activation must be an object".to_string())?;
        let enabled = act_obj
            .get("enabled")
            .and_then(|v| v.as_bool())
            .ok_or_else(|| "activation.enabled must be bool".to_string())?;
        let env_key = act_obj
            .get("envKey")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "activation.envKey must be string".to_string())?
            .to_string();
        (enabled, env_key)
    } else {
        (
            true,
            format!(
                "SEARCHER_FAMILY_SELECTOR_{}_ENABLED",
                computed_selector[2..].to_ascii_uppercase()
            ),
        )
    };
    let enabled = match family_env.and_then(|m| m.get(&env_key)) {
        None => default_enabled,
        Some(val) if val == "1" => true,
        Some(val) if val == "0" => false,
        Some(other) => {
            return Err(format!("{env_key} must be exactly '0' or '1', got '{other}'"));
        }
    };
    let activation = FamilyActivation {
        enabled,
        default_enabled,
        env_key,
    };

    let direct_state: Option<SelectorDirectStateSpec> = match obj.get("directState") {
        Some(v) if !v.is_null() => Some(
            serde_json::from_value(v.clone())
                .map_err(|e| format!("invalid directState: {e}"))?,
        ),
        _ => None,
    };

    let manager_custody: Option<ManagerCustodySpec> = match obj.get("managerCustody") {
        Some(v) if !v.is_null() => Some(
            serde_json::from_value(v.clone())
                .map_err(|e| format!("invalid managerCustody: {e}"))?,
        ),
        _ => None,
    };

    let physical_pool_activity: Vec<PhysicalPoolEventSpec> = match obj.get("physicalPoolActivity") {
        Some(v) if !v.is_null() => serde_json::from_value(v.clone())
            .map_err(|e| format!("invalid physicalPoolActivity: {e}"))?,
        _ => Vec::new(),
    };

    let touched_scopes: Option<SelectorTouchedScopesSpec> = match obj.get("touchedScopes") {
        Some(v) if !v.is_null() => Some(
            serde_json::from_value(v.clone())
                .map_err(|e| format!("invalid touchedScopes: {e}"))?,
        ),
        _ => None,
    };

    let oracle_touch_stateless_routers: Vec<String> = obj
        .get("oracleTouch")
        .and_then(|v| v.get("statelessRouters"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str())
                .filter_map(|s| parse_eth_address(s).ok().map(format_addr_lower))
                .collect()
        })
        .unwrap_or_default();

    // Normalize programs list: explicit `programs: [...]` OR single-program shorthand when
    // `programs` is absent and top-level program fields exist (matching `selector-native-definition.ts`).
    let normalized_programs: Vec<&serde_json::Value> = if let Some(progs) =
        obj.get("programs").and_then(|v| v.as_array())
    {
        progs.iter().collect()
    } else if matches!(
        domain,
        FamilyDomain::Swap | FamilyDomain::Protocol | FamilyDomain::Credit | FamilyDomain::Claim
    ) && (obj.contains_key("execution")
        || obj.contains_key("binding")
        || obj.contains_key("routes")
        || obj.contains_key("projection"))
    {
        vec![raw]
    } else {
        Vec::new()
    };

    let any_typed = normalized_programs
        .iter()
        .any(|p| p.get("type").and_then(|v| v.as_str()).is_some());
    let exec_programs: Vec<&serde_json::Value> = normalized_programs
        .iter()
        .copied()
        .filter(|p| p.get("type").and_then(|v| v.as_str()) != Some("independentIdentity"))
        .collect();
    let selected_exec_programs: Vec<&serde_json::Value> = if any_typed {
        normalized_programs
            .iter()
            .copied()
            .filter(|p| p.get("type").and_then(|v| v.as_str()) == Some("execution"))
            .collect()
    } else {
        exec_programs.clone()
    };

    let has_capable_execution_programs = match domain {
        FamilyDomain::Credit => !normalized_programs.is_empty(),
        FamilyDomain::Swap | FamilyDomain::Protocol => !exec_programs.is_empty(),
        FamilyDomain::Funding | FamilyDomain::Claim => false,
    };

    let has_capable_source_template = match domain {
        FamilyDomain::Credit => !normalized_programs.is_empty(),
        FamilyDomain::Swap | FamilyDomain::Protocol => {
            direct_state.is_some()
                && !selected_exec_programs.is_empty()
                && selected_exec_programs
                    .iter()
                    .all(|p| p.get("type").and_then(|v| v.as_str()) == Some("execution"))
        }
        FamilyDomain::Funding | FamilyDomain::Claim => false,
    };

    let graph_nomination = extract_graph_nomination(
        domain,
        &normalized_programs,
        &selected_exec_programs,
        manager_custody.is_some(),
    );

    let funding_meta = if domain == FamilyDomain::Funding {
        Some(parse_funding_meta(obj, &canonical_sighash)?)
    } else {
        None
    };

    Ok(SelectorFamilyDef {
        selector: computed_selector,
        signature,
        canonical_sighash,
        family_id,
        action_adapter_id,
        domain,
        activation,
        direct_state,
        manager_custody,
        physical_pool_activity,
        touched_scopes,
        oracle_touch_stateless_routers,
        has_capable_execution_programs,
        has_capable_source_template,
        graph_nomination,
        funding_meta,
    })
}

fn extract_graph_nomination(
    domain: FamilyDomain,
    all_programs: &[&serde_json::Value],
    selected_exec_programs: &[&serde_json::Value],
    has_manager_custody: bool,
) -> Option<GraphNominationMeta> {
    if domain == FamilyDomain::Credit {
        if selected_exec_programs.is_empty() {
            return None;
        }
        let first = selected_exec_programs[0];
        let proj = first.get("projection").or_else(|| first.get("binding"));
        let sb = proj.and_then(|p| p.get("stateBinding"));
        let credit_has_state_binding = sb.is_some();
        let credit_pool_namespace = sb
            .and_then(|s| s.get("poolNamespace"))
            .and_then(|v| v.as_str())
            .map(ToOwned::to_owned);
        return Some(GraphNominationMeta {
            slot_kind: "lend".to_string(),
            protocol_action: None,
            has_legacy_execution_assets: false,
            allows_native_assets: false,
            credit_has_state_binding,
            credit_pool_namespace,
        });
    }
    if !matches!(domain, FamilyDomain::Swap | FamilyDomain::Protocol) {
        return None;
    }
    if selected_exec_programs.is_empty() {
        return None;
    }
    let mut first_taxonomy: Option<(String, Option<String>)> = None;
    let mut has_legacy_execution_assets = false;
    for prog in selected_exec_programs {
        let dirs = prog
            .get("routes")
            .and_then(|r| r.get("directions"))
            .and_then(|d| d.as_array())?;
        if dirs.is_empty() {
            return None;
        }
        for dir in dirs {
            let tax = dir.get("taxonomy")?;
            let slot_kind = tax.get("slotKind").and_then(|v| v.as_str())?.to_string();
            let protocol_action = tax
                .get("protocolAction")
                .and_then(|v| v.as_str())
                .map(ToOwned::to_owned);
            let pair = (slot_kind, protocol_action);
            if let Some(prev) = &first_taxonomy {
                if prev != &pair {
                    return None;
                }
            } else {
                first_taxonomy = Some(pair);
            }
            if dir
                .get("executionAssets")
                .is_some_and(|v| !v.is_null())
            {
                has_legacy_execution_assets = true;
            }
        }
    }
    let (slot_kind, protocol_action) = first_taxonomy?;
    let has_identity_native = all_programs.iter().any(|p| {
        p.get("type").and_then(|v| v.as_str()) == Some("independentIdentity")
            && p.get("binding")
                .and_then(|b| b.get("descriptor"))
                .and_then(|d| d.get("allowNativeToken"))
                .and_then(|v| v.as_bool())
                == Some(true)
    });
    let has_projection_native = selected_exec_programs.iter().any(|p| {
        p.get("projection")
            .and_then(|b| b.get("descriptor"))
            .and_then(|d| d.get("allowNativeToken"))
            .and_then(|v| v.as_bool())
            == Some(true)
    });
    let allows_native_assets = has_manager_custody
        || has_legacy_execution_assets
        || has_identity_native
        || has_projection_native;
    Some(GraphNominationMeta {
        slot_kind,
        protocol_action,
        has_legacy_execution_assets,
        allows_native_assets,
        credit_has_state_binding: false,
        credit_pool_namespace: None,
    })
}

fn parse_funding_meta(
    obj: &serde_json::Map<String, serde_json::Value>,
    canonical_sighash: &str,
) -> Result<FundingDefinitionMeta, String> {
    let cb_sig = obj
        .get("execution")
        .and_then(|e| e.get("callback"))
        .and_then(|c| c.get("signature"))
        .and_then(|s| s.as_str())
        .ok_or_else(|| "funding definition missing execution.callback.signature".to_string())?;
    let (_, callback_selector) = canonical_function_sighash_and_selector(cb_sig)?;

    let params = obj
        .get("parameters")
        .and_then(|p| p.as_array())
        .ok_or_else(|| "funding definition missing parameters".to_string())?;
    let mut assets_idx: Option<usize> = None;
    let mut amounts_idx: Option<usize> = None;
    for p in params {
        let role = p.get("role").and_then(|r| r.as_str());
        let path0 = p
            .get("path")
            .and_then(|a| a.as_array())
            .and_then(|a| a.first())
            .and_then(|v| v.as_u64())
            .and_then(|v| usize::try_from(v).ok());
        match (role, path0) {
            (Some("tokenIn"), Some(idx)) => assets_idx = Some(idx),
            (Some("amountIn"), Some(idx)) => amounts_idx = Some(idx),
            _ => {}
        }
    }
    let assets_param_index =
        assets_idx.ok_or_else(|| "funding definition missing tokenIn parameter".to_string())?;
    let amounts_param_index =
        amounts_idx.ok_or_else(|| "funding definition missing amountIn parameter".to_string())?;

    // Check if assets parameter type is `address[]` vs `address`.
    let open = canonical_sighash
        .find('(')
        .ok_or_else(|| "invalid funding sighash".to_string())?;
    let close = canonical_sighash
        .rfind(')')
        .ok_or_else(|| "invalid funding sighash".to_string())?;
    let arg_types: Vec<&str> = canonical_sighash[open + 1..close].split(',').collect();
    let asset_ty = arg_types
        .get(assets_param_index)
        .copied()
        .ok_or_else(|| "funding assets_param_index out of range".to_string())?;
    let multiple_assets = asset_ty == "address[]";

    let direct_state_provider_watch = obj
        .get("funding")
        .and_then(|f| f.get("directState"))
        .is_some_and(|ds| {
            ds.get("watch").and_then(|v| v.as_str()) == Some("pool-touch")
                && ds.get("pool").and_then(|v| v.as_str()) == Some("$provider")
        });

    Ok(FundingDefinitionMeta {
        callback_selector,
        assets_param_index,
        amounts_param_index,
        multiple_assets,
        direct_state_provider_watch,
    })
}

/// Validates and normalizes an address string, returning `None` for zero/invalid addresses.
pub fn normalize_non_zero_address(raw: &str) -> Option<Address> {
    let addr = parse_eth_address(raw).ok()?;
    if addr == Address::ZERO {
        None
    } else {
        Some(addr)
    }
}
