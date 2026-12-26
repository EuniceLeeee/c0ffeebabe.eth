//! Rule 1 (Catalog / Selector Coverage, Fingerprints & Readiness) (`#![forbid(unsafe_code)]`).
//!
//! Pure-Rust port of:
//! - `protocol-acceptance-guard-core.mjs`: `discoverAdaptedSelectorFamilies`,
//!   `computeFamilyBundleSha256`, `computeFamilyDiscoveryHash`, `computeFamilyPricingHash`,
//!   `computeIndependentProgramHash`.
//! - `protocol-acceptance-test.ts`: Gate 1 (`edge-discovery`) tx coverage evaluation
//!   (`>= 85.0%` for swap/protocol/credit, `>= 75.0%` for claim; `dormantZeroTx` PASS),
//!   cross-family & credit-unwind bucket exclusions, `l1FamilyFingerprint`, `activation.json`,
//!   and `program-bindings` integrity checks.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};

use mev_selector_vm::definition::{
    SelectorFamilyDomain, SelectorNativeCatalog, SelectorNativeFamilyBundle,
    compute_independent_program_hash_from_dir, compute_release_source_bundle_sha256,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ready::canonical::sha256_hex;
use crate::ready::{ActivationDocument, ProgramBindingEntry, SqlPriceEdge};

pub const ACCEPTANCE_GATE1_MIN_DISCOVERY_PCT: f64 = 85.0;
pub const CLAIM_ACCEPTANCE_GATE1_MIN_DISCOVERY_PCT: f64 = 75.0;
pub const PRICING_HASH_SCHEMA_VERSION: u32 = 2;

/// One adapted selector family discovered under `venues/selector-native/`.
#[derive(Debug, Clone)]
pub struct AdaptedFamilyInfo {
    pub selector: String,
    pub family_id: String,
    pub domain: SelectorFamilyDomain,
    pub family_dir: PathBuf,
    pub enabled: bool,
    pub default_enabled: bool,
    pub env_key: Option<String>,
    pub semantic_digest: String,
    pub discovery_hash: String,
    pub pricing_hash: String,
    pub program_ids: Vec<String>,
    pub program_keys: Vec<String>,
    pub program_files: Vec<String>,
    pub program_hashes: Vec<String>,
}

/// Optional cross-family collision bucket inside `selector-tx-counts.json`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrossFamilyCollisionBucket {
    pub target: String,
    pub count: u64,
    #[serde(default)]
    pub kind: Option<String>,
}

/// Raw census row per selector (either from `selector-tx-counts.json`, `claim-manifest.json`,
/// or sealed `protocol-acceptance-receipt.json` metrics).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectorTxCensusEntry {
    #[serde(default)]
    pub selector_tx_count: u64,
    #[serde(default)]
    pub classified_excluded_tx_count: u64,
    #[serde(default)]
    pub cross_family_excluded_tx_count: u64,
    #[serde(default)]
    pub credit_unwind_excluded_tx_count: u64,
    #[serde(default)]
    pub valid_selector_tx_count: Option<u64>,
    #[serde(default)]
    pub covered_tx_count: u64,
    #[serde(default)]
    pub fully_covered_tx_count: Option<u64>,
    #[serde(default)]
    pub cross_family_collision_buckets: Vec<CrossFamilyCollisionBucket>,
}

/// Rule 1 evaluation result for a single adapted selector family.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rule1FamilyEvaluation {
    pub selector: String,
    pub domain: String,
    pub passed: bool,
    pub dormant_zero_tx: bool,
    pub selector_tx_count: u64,
    pub physical_excluded_tx_count: u64,
    pub cross_family_excluded_tx_count: u64,
    pub credit_unwind_excluded_tx_count: u64,
    pub valid_selector_tx_count: u64,
    pub covered_tx_count: u64,
    pub fully_covered_tx_count: u64,
    pub tx_discovery_pct: Option<f64>,
    pub full_tx_discovery_pct: Option<f64>,
    pub program_count: usize,
    pub program_bindings_count: usize,
    pub active_in_activation: bool,
    pub failure_reasons: Vec<String>,
}

/// Complete Rule 1 verification summary across all 177 catalog families / 126 adapted families.
#[derive(Debug, Clone)]
pub struct Rule1Report {
    pub total_catalog_families: usize,
    pub adapted_families: Vec<AdaptedFamilyInfo>,
    pub l1_family_fingerprint: String,
    pub activation_active_count: usize,
    pub activation_excluded_count: usize,
    pub program_binding_count: usize,
    pub evaluations: BTreeMap<String, Rule1FamilyEvaluation>,
    pub passed_count: usize,
    pub failed_count: usize,
    pub global_violations: Vec<String>,
}

/// Discovers all adapted selector families (`edge-discovery.json` + >=1 program or inline credit)
/// from a loaded 177-family [`SelectorNativeCatalog`].
pub fn discover_adapted_families(
    catalog: &SelectorNativeCatalog,
    family_env: &BTreeMap<String, String>,
) -> Result<Vec<AdaptedFamilyInfo>, String> {
    let mut out = Vec::new();
    for bundle in catalog.families.values() {
        if !bundle.is_adapted() {
            continue;
        }
        let info = build_adapted_family_info(bundle, family_env)?;
        out.push(info);
    }
    out.sort_by(|a, b| a.selector.cmp(&b.selector));
    Ok(out)
}

fn build_adapted_family_info(
    bundle: &SelectorNativeFamilyBundle,
    family_env: &BTreeMap<String, String>,
) -> Result<AdaptedFamilyInfo, String> {
    let default_enabled = bundle.activation.as_ref().map(|a| a.enabled).unwrap_or(false);
    let env_key = bundle.activation.as_ref().map(|a| a.env_key.clone());
    let enabled = bundle.is_enabled(family_env)?;

    let exec_progs = bundle.execution_programs();
    let mut program_ids = Vec::with_capacity(exec_progs.len());
    let mut program_keys = Vec::with_capacity(exec_progs.len());
    let mut program_files = Vec::with_capacity(exec_progs.len());
    let mut program_hashes = Vec::with_capacity(exec_progs.len());

    for (idx, prog) in exec_progs.iter().enumerate() {
        program_ids.push(prog.program_id.clone());
        program_keys.push(prog.program_key.clone());
        let pfile = prog.program_file.clone().unwrap_or_else(|| {
            if bundle.domain == SelectorFamilyDomain::Credit {
                format!("inline-credit:{idx}")
            } else {
                format!("{}.program.json", prog.program_id)
            }
        });
        let phash = if let Some(ref existing) = prog.program_hash {
            existing.clone()
        } else {
            compute_independent_program_hash_from_dir(&bundle.family_dir, &pfile, &prog.program_key)
                .unwrap_or_else(|_| sha256_hex(prog.program_key.as_bytes()))
        };
        program_files.push(pfile);
        program_hashes.push(phash);
    }

    let discovery_hash = compute_family_discovery_hash(&bundle.family_dir);
    let pricing_hash = compute_family_pricing_hash(
        &bundle.family_dir,
        &bundle.semantic_digest,
        bundle.domain == SelectorFamilyDomain::Credit,
    );

    Ok(AdaptedFamilyInfo {
        selector: bundle.selector.to_ascii_lowercase(),
        family_id: bundle.family_id.clone(),
        domain: bundle.domain,
        family_dir: bundle.family_dir.clone(),
        enabled,
        default_enabled,
        env_key,
        semantic_digest: bundle.semantic_digest.clone(),
        discovery_hash,
        pricing_hash,
        program_ids,
        program_keys,
        program_files,
        program_hashes,
    })
}

fn compute_edge_discovery_items(family_dir: &Path) -> Vec<Value> {
    let mut items = Vec::new();
    for rel in ["edge-discovery.json", "discover.mjs"] {
        let full = family_dir.join(rel);
        if let Ok(bytes) = fs::read(&full) {
            items.push(serde_json::json!([rel, sha256_hex(&bytes)]));
        }
    }
    if let Some(dir_name) = family_dir.file_name().and_then(|s| s.to_str()) {
        if let Some(rest) = dir_name.strip_prefix("selector-") {
            if let Some(hex_tag) = rest.strip_suffix("-family") {
                let def_file =
                    family_dir.join(format!("selector-{}.json", hex_tag.to_ascii_lowercase()));
                if let Ok(text) = fs::read_to_string(&def_file) {
                    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&text) {
                        let mut disc_fields = serde_json::Map::new();
                        for k in ["discovery", "actionReceipt", "settlementProof"] {
                            if let Some(v) = map.get(k) {
                                disc_fields.insert(k.to_string(), v.clone());
                            }
                        }
                        if !disc_fields.is_empty() {
                            items.push(serde_json::json!([
                                "defDiscovery",
                                Value::Object(disc_fields)
                            ]));
                        }
                    }
                }
            }
        }
    }
    let programs_dir = family_dir.join("programs");
    if let Ok(rd) = fs::read_dir(&programs_dir) {
        let mut names: Vec<String> = rd
            .flatten()
            .filter_map(|e| {
                let s = e.file_name().to_string_lossy().into_owned();
                s.ends_with(".program.json").then_some(s)
            })
            .collect();
        names.sort();
        let mut req_specs = Vec::new();
        for name in names {
            if let Ok(text) = fs::read_to_string(programs_dir.join(&name)) {
                if let Ok(parsed) = serde_json::from_str::<Value>(&text) {
                    let reqs = parsed
                        .get("requirements")
                        .or_else(|| parsed.get("execution").and_then(|e| e.get("requirements")))
                        .or_else(|| parsed.get("paramRequirements"));
                    if let Some(r) = reqs {
                        req_specs.push(serde_json::json!([name, r]));
                    }
                }
            }
        }
        if !req_specs.is_empty() {
            items.push(serde_json::json!(["paramWitnessSpecs", req_specs]));
        }
    }
    items
}

/// Deterministic Gate 1 discovery hash for a family directory.
pub fn compute_family_discovery_hash(family_dir: &Path) -> String {
    let mut items = vec![serde_json::json!(["censusSchemaVersion", 2])];
    items.extend(compute_edge_discovery_items(family_dir));
    let bytes = serde_json::to_vec(&items).unwrap_or_default();
    sha256_hex(&bytes)
}

/// Deterministic Gate 2 pricing hash for a family directory.
pub fn compute_family_pricing_hash(
    family_dir: &Path,
    semantic_digest: &str,
    is_credit: bool,
) -> String {
    let mut items = vec![
        serde_json::json!(["pricingHashVersion", PRICING_HASH_SCHEMA_VERSION]),
        serde_json::json!(["edgeDiscovery", compute_edge_discovery_items(family_dir)]),
        serde_json::json!(["familyBundle", semantic_digest]),
    ];
    if is_credit {
        items.push(serde_json::json!(["creditTransportSchema", 3]));
    }
    let bytes = serde_json::to_vec(&items).unwrap_or_default();
    sha256_hex(&bytes)
}

/// Loads raw `selector-tx-counts.json` (map of lowercase selector -> `SelectorTxCensusEntry`).
pub fn load_selector_tx_counts_json(
    path: &Path,
) -> Result<BTreeMap<String, SelectorTxCensusEntry>, String> {
    let text = fs::read_to_string(path)
        .map_err(|e| format!("read selector-tx-counts '{}': {e}", path.display()))?;
    let raw: BTreeMap<String, Value> = serde_json::from_str(&text)
        .map_err(|e| format!("parse selector-tx-counts '{}': {e}", path.display()))?;
    let mut out = BTreeMap::new();
    for (sel, val) in raw {
        let entry: SelectorTxCensusEntry = serde_json::from_value(val)
            .map_err(|e| format!("parse selector-tx-counts entry {sel}: {e}"))?;
        out.insert(sel.to_ascii_lowercase(), entry);
    }
    Ok(out)
}

/// Extracts selector census entries from a sealed `protocol-acceptance-receipt.json` document
/// (used when the 129 MiB raw `selector-tx-counts.json` is not separately supplied).
pub fn extract_census_from_sealed_receipt(
    receipt_json: &Value,
) -> BTreeMap<String, SelectorTxCensusEntry> {
    let mut out = BTreeMap::new();
    let Some(fams) = receipt_json.get("families").and_then(Value::as_object) else {
        return out;
    };
    for (sel, rec) in fams {
        let Some(m) = rec.get("metrics").and_then(Value::as_object) else {
            continue;
        };
        let get_u64 = |k: &str| m.get(k).and_then(Value::as_u64).unwrap_or(0);
        let entry = SelectorTxCensusEntry {
            selector_tx_count: get_u64("selectorTxCount"),
            classified_excluded_tx_count: get_u64("physicalExcludedTxCount"),
            cross_family_excluded_tx_count: get_u64("crossFamilyExcludedTxCount"),
            credit_unwind_excluded_tx_count: get_u64("creditUnwindExcludedTxCount"),
            valid_selector_tx_count: m.get("validSelectorTxCount").and_then(Value::as_u64),
            covered_tx_count: get_u64("coveredTxCount"),
            fully_covered_tx_count: m.get("fullyCoveredTxCount").and_then(Value::as_u64),
            cross_family_collision_buckets: Vec::new(),
        };
        out.insert(sel.to_ascii_lowercase(), entry);
    }
    out
}

/// Verifies every selector-native file recorded in `release.json`'s `files` array against the
/// actual files on disk under `venues_root` (P0-15).
///
/// Rejects path traversal, missing files, SHA-256 content mismatches, and unexpected/unsealed
/// files inside `venues_root` so a swapped or tampered `--venues-root` can NEVER inherit a
/// sealed release manifest's `l1FamilyFingerprint`.
pub fn verify_venues_root_against_release_files(
    venues_root: &Path,
    release_files: &[(String, String)],
) -> Result<usize, String> {
    if release_files.is_empty() {
        return Ok(0);
    }
    if !venues_root.is_dir() {
        return Err(format!(
            "venues_root '{}' does not exist or is not a directory",
            venues_root.display()
        ));
    }
    let canonical_root = fs::canonicalize(venues_root).map_err(|e| {
        format!(
            "failed to canonicalize venues_root '{}': {e}",
            venues_root.display()
        )
    })?;

    let mut expected_by_rel: BTreeMap<String, String> = BTreeMap::new();
    for (raw_rel, expected_sha) in release_files {
        let norm_rel = raw_rel.replace('\\', "/");
        let subpath = if let Some(idx) = norm_rel.find("venues/selector-native/") {
            &norm_rel[idx + "venues/selector-native/".len()..]
        } else if let Some(rest) = norm_rel.strip_prefix("selector-native/") {
            rest
        } else {
            continue;
        };
        if subpath.is_empty()
            || subpath.starts_with('/')
            || subpath.split('/').any(|seg| seg.is_empty() || seg == "." || seg == "..")
        {
            return Err(format!(
                "invalid selector-native path '{raw_rel}' in release.json files manifest"
            ));
        }
        let sha_norm = expected_sha
            .trim()
            .strip_prefix("0x")
            .or_else(|| expected_sha.trim().strip_prefix("0X"))
            .unwrap_or(expected_sha.trim())
            .to_ascii_lowercase();
        if sha_norm.len() != 64 || !sha_norm.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(format!(
                "malformed SHA-256 '{expected_sha}' for selector file '{raw_rel}' in release.json"
            ));
        }
        expected_by_rel.insert(subpath.to_string(), sha_norm);
    }

    if expected_by_rel.is_empty() {
        return Err(
            "release.json files manifest contains zero venues/selector-native entries; refusing unverified venues_root"
                .to_string(),
        );
    }

    for (subpath, expected_sha) in &expected_by_rel {
        let full = venues_root.join(subpath);
        if !full.is_file() {
            return Err(format!(
                "venues-root '{}' missing sealed selector file '{subpath}' recorded in release.json",
                venues_root.display()
            ));
        }
        let real = fs::canonicalize(&full).map_err(|e| {
            format!(
                "failed to canonicalize venues-root selector file '{subpath}': {e}"
            )
        })?;
        if !real.starts_with(&canonical_root) || real == canonical_root {
            return Err(format!(
                "venues-root selector file '{subpath}' escapes venues_root '{}'",
                canonical_root.display()
            ));
        }
        let bytes = fs::read(&real).map_err(|e| {
            format!(
                "failed to read venues-root selector file '{subpath}': {e}"
            )
        })?;
        let actual_sha = sha256_hex(&bytes);
        if actual_sha != *expected_sha {
            return Err(format!(
                "venues-root selector file '{subpath}' SHA-256 mismatch vs release.json: expected={expected_sha}, actual={actual_sha}"
            ));
        }
    }

    // Walk actual files under `venues_root` and fail closed if any unsealed/extra file is present.
    let mut stack = vec![canonical_root.clone()];
    while let Some(dir) = stack.pop() {
        let entries = fs::read_dir(&dir)
            .map_err(|e| format!("failed to read venues_root dir '{}': {e}", dir.display()))?;
        for entry_res in entries {
            let entry =
                entry_res.map_err(|e| format!("failed to iterate venues_root dir: {e}"))?;
            let path = entry.path();
            let real = fs::canonicalize(&path).map_err(|e| {
                format!(
                    "failed to canonicalize venues_root entry '{}': {e}",
                    path.display()
                )
            })?;
            if !real.starts_with(&canonical_root) {
                return Err(format!(
                    "venues-root entry '{}' escapes venues_root '{}'",
                    path.display(),
                    canonical_root.display()
                ));
            }
            if real.is_dir() {
                stack.push(real);
            } else if real.is_file() {
                let rel = real
                    .strip_prefix(&canonical_root)
                    .map_err(|e| format!("strip_prefix venues_root entry: {e}"))?
                    .to_string_lossy()
                    .replace('\\', "/");
                if !expected_by_rel.contains_key(&rel) {
                    return Err(format!(
                        "venues-root '{}' contains unexpected/unsealed file '{rel}' not recorded in release.json",
                        venues_root.display()
                    ));
                }
            }
        }
    }

    Ok(expected_by_rel.len())
}

/// Evaluates Rule 1 across all 177 catalog families and 126 adapted selector families.
#[allow(clippy::too_many_arguments)]
pub fn evaluate_rule1_catalog_and_coverage(
    catalog: &SelectorNativeCatalog,
    venues_root: &Path,
    release_files: &[(String, String)],
    activation: Option<&ActivationDocument>,
    program_bindings: &BTreeMap<String, ProgramBindingEntry>,
    sql_edges: &[SqlPriceEdge],
    census_by_selector: &BTreeMap<String, SelectorTxCensusEntry>,
    quoted_pool_selectors: &HashMap<String, BTreeSet<String>>,
    sealed_receipt_json: Option<&Value>,
) -> Result<Rule1Report, String> {
    if !release_files.is_empty() {
        verify_venues_root_against_release_files(venues_root, release_files)?;
    }
    let family_env = activation
        .map(|a| a.family_env.clone())
        .unwrap_or_default();
    let adapted_families = discover_adapted_families(catalog, &family_env)?;
    let l1_family_fingerprint = if !release_files.is_empty() {
        compute_release_source_bundle_sha256(release_files)?
    } else {
        let mut pairs: Vec<(String, String)> = catalog
            .families
            .values()
            .map(|b| (b.selector.clone(), b.semantic_digest.clone()))
            .collect();
        pairs.sort();
        let bytes = serde_json::to_vec(&pairs).unwrap_or_default();
        sha256_hex(&bytes)
    };

    let active_set: BTreeSet<String> = activation
        .map(|a| {
            a.active_selectors
                .iter()
                .map(|s| s.to_ascii_lowercase())
                .collect()
        })
        .unwrap_or_default();

    let mut global_violations = Vec::new();
    if catalog.families.len() < adapted_families.len() {
        global_violations.push(format!(
            "catalog family count {} < adapted family count {}",
            catalog.families.len(),
            adapted_families.len()
        ));
    }

    // Count SQL edges & program bindings per selector.
    let mut edge_count_by_sel: HashMap<String, usize> = HashMap::new();
    for edge in sql_edges {
        *edge_count_by_sel
            .entry(edge.selector.to_ascii_lowercase())
            .or_insert(0) += 1;
    }
    let mut bindings_count_by_sel: HashMap<String, usize> = HashMap::new();
    for entry in program_bindings.values() {
        *bindings_count_by_sel
            .entry(entry.selector.to_ascii_lowercase())
            .or_insert(0) += 1;
    }

    // Verify activation.json selectors all exist in the adapted catalog.
    let adapted_sel_set: BTreeSet<String> = adapted_families
        .iter()
        .map(|f| f.selector.clone())
        .collect();
    for act_sel in &active_set {
        if !adapted_sel_set.contains(act_sel) {
            global_violations.push(format!(
                "activation.json lists unknown/unadapted selector {act_sel}"
            ));
        }
    }

    // Fallback census from sealed receipt if a selector wasn't in external census map.
    let sealed_census = sealed_receipt_json
        .map(extract_census_from_sealed_receipt)
        .unwrap_or_default();

    let mut evaluations = BTreeMap::new();
    let mut passed_count = 0usize;
    let mut failed_count = 0usize;

    for fam in &adapted_families {
        let sel = &fam.selector;
        let is_claim = fam.domain == SelectorFamilyDomain::Claim;
        let min_pct = if is_claim {
            CLAIM_ACCEPTANCE_GATE1_MIN_DISCOVERY_PCT
        } else {
            ACCEPTANCE_GATE1_MIN_DISCOVERY_PCT
        };
        let census = census_by_selector
            .get(sel)
            .or_else(|| sealed_census.get(sel));
        let sel_edge_count = edge_count_by_sel.get(sel).copied().unwrap_or(0);
        let prog_bind_count = bindings_count_by_sel.get(sel).copied().unwrap_or(0);

        let mut failure_reasons = Vec::new();
        if fam.program_ids.is_empty() {
            failure_reasons.push(format!("Rule 1 FAIL: family {sel} has 0 execution programs"));
        }

        let (
            selector_tx_count,
            physical_excluded_tx_count,
            cross_family_excluded_tx_count,
            credit_unwind_excluded_tx_count,
            valid_selector_tx_count,
            covered_tx_count,
            fully_covered_tx_count,
            dormant_zero_tx,
            tx_discovery_pct,
            full_tx_discovery_pct,
        ) = if let Some(c) = census {
            let mut cross_excl = c.cross_family_excluded_tx_count;
            let mut credit_excl = c.credit_unwind_excluded_tx_count;
            if !c.cross_family_collision_buckets.is_empty() {
                for b in &c.cross_family_collision_buckets {
                    let tgt = b.target.to_ascii_lowercase();
                    let other_quoted = quoted_pool_selectors
                        .get(&tgt)
                        .map(|sels| sels.iter().any(|other| other != sel))
                        .unwrap_or(false);
                    if b.kind.as_deref() == Some("credit-unwind") {
                        if fam.domain == SelectorFamilyDomain::Credit {
                            credit_excl = credit_excl.saturating_add(b.count);
                        }
                    } else if other_quoted {
                        cross_excl = cross_excl.saturating_add(b.count);
                    }
                }
            }
            let computed_valid = c
                .selector_tx_count
                .saturating_sub(c.classified_excluded_tx_count)
                .saturating_sub(cross_excl)
                .saturating_sub(credit_excl)
                .max(c.covered_tx_count);
            let valid_tx = c.valid_selector_tx_count.unwrap_or(computed_valid);
            let raw_full = c.fully_covered_tx_count.unwrap_or(c.covered_tx_count);
            let eff_full = if is_claim {
                raw_full
            } else {
                c.covered_tx_count.min(raw_full.saturating_add(cross_excl))
            };
            let dormant = valid_tx == 0 && c.covered_tx_count == 0 && sel_edge_count == 0;
            let pct = if valid_tx == 0 {
                None
            } else {
                let raw_pct = (c.covered_tx_count as f64 / valid_tx as f64) * 100.0;
                Some((raw_pct * 100.0).round() / 100.0)
            };
            let full_pct = if valid_tx == 0 {
                None
            } else {
                let raw_fpct = (eff_full as f64 / valid_tx as f64) * 100.0;
                Some((raw_fpct * 100.0).round() / 100.0)
            };
            if !dormant {
                match pct {
                    None => failure_reasons.push(format!(
                        "Rule 1 FAIL: valid Tx discovery coverage n/a < {min_pct:.2}% ({}/{})",
                        c.covered_tx_count, valid_tx
                    )),
                    Some(p) if p < min_pct => failure_reasons.push(format!(
                        "Rule 1 FAIL: valid Tx discovery coverage {p:.2}% < {min_pct:.2}% ({}/{})",
                        c.covered_tx_count, valid_tx
                    )),
                    _ => {}
                }
                if is_claim {
                    if let Some(fp) = full_pct {
                        if fp < min_pct {
                            failure_reasons.push(format!(
                                "Gate 1 FAIL: fullTxDiscoveryPct {fp:.2}% ({eff_full}/{valid_tx}) < {min_pct:.2}%"
                            ));
                        }
                    }
                }
            }
            (
                c.selector_tx_count,
                c.classified_excluded_tx_count,
                cross_excl,
                credit_excl,
                valid_tx,
                c.covered_tx_count,
                eff_full,
                dormant,
                pct,
                full_pct,
            )
        } else {
            let dormant = sel_edge_count == 0;
            if !dormant {
                failure_reasons.push(format!("Rule 1 FAIL: missing selector census entry for {sel}"));
            }
            (0, 0, 0, 0, 0, 0, 0, dormant, None, None)
        };

        let passed = failure_reasons.is_empty();
        if passed {
            passed_count += 1;
        } else {
            failed_count += 1;
        }

        evaluations.insert(
            sel.clone(),
            Rule1FamilyEvaluation {
                selector: sel.clone(),
                domain: fam.domain.as_str().to_string(),
                passed,
                dormant_zero_tx,
                selector_tx_count,
                physical_excluded_tx_count,
                cross_family_excluded_tx_count,
                credit_unwind_excluded_tx_count,
                valid_selector_tx_count,
                covered_tx_count,
                fully_covered_tx_count,
                tx_discovery_pct,
                full_tx_discovery_pct,
                program_count: fam.program_ids.len(),
                program_bindings_count: prog_bind_count,
                active_in_activation: active_set.contains(sel),
                failure_reasons,
            },
        );
    }

    Ok(Rule1Report {
        total_catalog_families: catalog.families.len(),
        adapted_families,
        l1_family_fingerprint,
        activation_active_count: active_set.len(),
        activation_excluded_count: activation.map(|a| a.excluded_by_selector.len()).unwrap_or(0),
        program_binding_count: program_bindings.len(),
        evaluations,
        passed_count,
        failed_count,
        global_violations,
    })
}
