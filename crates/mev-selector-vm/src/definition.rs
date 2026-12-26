//! Full 177-family declarative directory loader, normalization, Stage 1.2 SHA-256
//! fingerprint/digest projection (`l1FamilyFingerprint`, `semanticDigest`, `programHash`,
//! `programKey`, `activation.json`), and `FamilyCallFoldingPolicy` builder.

#![forbid(unsafe_code)]

use crate::call_tree_folding::{FamilyCallFoldingPolicy, is_hex_address};
use crate::canonical_identity::{CanonicalVal, hash_canonical, selector_family_identity};
use crate::declarative_values::DeclVal;
use crate::json_bridge::{canonical_json_string, json_to_canonical, json_to_decl};
use indexmap::{IndexMap, IndexSet};
use mev_contracts::EntryMode;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

/// Backward-compatible summary descriptor stored inside [`SelectorFamilyRegistry`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectorFamilyDescriptor {
    pub family_id: String,
    pub semantic_digest: String,
    pub program_hash: String,
}

/// Deterministic insertion-ordered registry keyed by family ID (`indexmap`) + SHA-256 fingerprint (`sha2`).
#[derive(Debug, Clone, Default)]
pub struct SelectorFamilyRegistry {
    pub entry_mode: Option<EntryMode>,
    pub families: IndexMap<String, SelectorFamilyDescriptor>,
}

impl SelectorFamilyRegistry {
    pub fn compute_fingerprint_sha256(&self) -> String {
        let mut hasher = Sha256::new();
        for (k, v) in &self.families {
            hasher.update(k.as_bytes());
            hasher.update(b":");
            hasher.update(v.semantic_digest.as_bytes());
            hasher.update(b"\n");
        }
        format!("0x{:x}", hasher.finalize())
    }
}

/// Domain tag declared in `selector-<hex>.json`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SelectorFamilyDomain {
    Swap,
    Protocol,
    Credit,
    Funding,
    Claim,
}

impl SelectorFamilyDomain {
    pub fn parse(s: &str) -> Result<Self, String> {
        match s {
            "swap" => Ok(Self::Swap),
            "protocol" => Ok(Self::Protocol),
            "credit" => Ok(Self::Credit),
            "funding" => Ok(Self::Funding),
            "claim" => Ok(Self::Claim),
            other => Err(format!("unknown selector-native domain: {other}")),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Swap => "swap",
            Self::Protocol => "protocol",
            Self::Credit => "credit",
            Self::Funding => "funding",
            Self::Claim => "claim",
        }
    }
}

/// Activation block declared in `selector-<hex>.json`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FamilyActivationSpec {
    pub enabled: bool,
    pub env_key: String,
}

/// Single compiled program entry inside a selector-native family.
#[derive(Debug, Clone)]
pub struct LoadedSelectorProgram {
    pub program_id: String,
    pub program_file: Option<String>,
    pub program_type: Option<String>,
    pub program_key: String,
    pub program_hash: Option<String>,
    pub raw: DeclVal,
}

/// Complete loaded representation of one `selector-<hex>-family` directory.
#[derive(Debug, Clone)]
pub struct SelectorNativeFamilyBundle {
    pub selector: String,
    pub selector_hex: String,
    pub signature: String,
    pub family_id: String,
    pub domain: SelectorFamilyDomain,
    pub format: String,
    pub family_dir: PathBuf,
    pub activation: Option<FamilyActivationSpec>,
    pub unsupported_reason: Option<String>,
    pub semantic_digest: String,
    pub raw_definition: DeclVal,
    pub touched_json: Option<DeclVal>,
    pub execution_source: Option<DeclVal>,
    pub identity_source: Option<DeclVal>,
    pub edge_discovery: Option<DeclVal>,
    pub programs: Vec<LoadedSelectorProgram>,
    pub program_sources: BTreeMap<String, DeclVal>,
}

impl SelectorNativeFamilyBundle {
    /// Execution programs only (excludes `independentIdentity` programs).
    pub fn execution_programs(&self) -> Vec<&LoadedSelectorProgram> {
        self.programs
            .iter()
            .filter(|p| p.program_type.as_deref() != Some("independentIdentity"))
            .collect()
    }

    /// Independent identity programs only.
    pub fn identity_programs(&self) -> Vec<&LoadedSelectorProgram> {
        self.programs
            .iter()
            .filter(|p| p.program_type.as_deref() == Some("independentIdentity"))
            .collect()
    }

    /// Whether this family is an adapted family (has `edge-discovery.json` and >= 1 program or inline credit).
    pub fn is_adapted(&self) -> bool {
        self.edge_discovery.is_some()
            && (!self.program_sources.is_empty() || self.domain == SelectorFamilyDomain::Credit)
    }

    /// Whether this family is enabled given environment overrides (`"0"` / `"1"`).
    pub fn is_enabled(&self, env_overrides: &BTreeMap<String, String>) -> Result<bool, String> {
        let Some(ref act) = self.activation else {
            return Ok(false);
        };
        if let Some(val) = env_overrides.get(&act.env_key) {
            return match val.as_str() {
                "1" => Ok(true),
                "0" => Ok(false),
                other => Err(format!("{} must be exactly 0 or 1, got {other}", act.env_key)),
            };
        }
        Ok(act.enabled)
    }
}

/// Complete 177-family loaded catalog from `venues/selector-native/`.
#[derive(Debug, Clone)]
pub struct SelectorNativeCatalog {
    pub venues_root: PathBuf,
    pub families: IndexMap<String, SelectorNativeFamilyBundle>,
}

impl SelectorNativeCatalog {
    /// Load and validate all `selector-<hex>-family` directories under `venues_root`.
    pub fn load_from_dir(venues_root: impl AsRef<Path>) -> Result<Self, String> {
        let root = venues_root.as_ref().to_path_buf();
        let entries = fs::read_dir(&root)
            .map_err(|e| format!("failed to read selector-native dir {}: {e}", root.display()))?;
        let mut dir_names = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|e| format!("dir entry error: {e}"))?;
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if extract_selector_hex_tag(&name).is_some() && name.starts_with("selector-") && name.ends_with("-family") {
                dir_names.push(name);
            }
        }
        dir_names.sort();

        let mut families = IndexMap::with_capacity(dir_names.len());
        for dir_name in dir_names {
            let family_dir = root.join(&dir_name);
            let bundle = load_single_family_dir(&family_dir, &root)?;
            families.insert(bundle.selector.clone(), bundle);
        }
        Ok(Self {
            venues_root: root,
            families,
        })
    }

    /// Build a backward-compatible [`SelectorFamilyRegistry`] keyed by `family_id`.
    pub fn to_registry(&self, entry_mode: Option<EntryMode>) -> SelectorFamilyRegistry {
        let mut families = IndexMap::with_capacity(self.families.len());
        for bundle in self.families.values() {
            let first_prog_hash = bundle
                .execution_programs()
                .first()
                .and_then(|p| p.program_hash.clone())
                .unwrap_or_else(|| bundle.semantic_digest.clone());
            families.insert(
                bundle.family_id.clone(),
                SelectorFamilyDescriptor {
                    family_id: bundle.family_id.clone(),
                    semantic_digest: bundle.semantic_digest.clone(),
                    program_hash: first_prog_hash,
                },
            );
        }
        SelectorFamilyRegistry {
            entry_mode,
            families,
        }
    }

    /// Project active selectors matching `activation.json` (`activeSelectors` sorted by selector).
    pub fn project_active_selectors(
        &self,
        env_overrides: &BTreeMap<String, String>,
    ) -> Result<Vec<String>, String> {
        let mut active = Vec::new();
        for bundle in self.families.values() {
            if bundle.is_adapted() && bundle.is_enabled(env_overrides)? {
                active.push(bundle.selector.clone());
            }
        }
        active.sort();
        Ok(active)
    }

    /// Build a [`FamilyCallFoldingPolicy`] matching `selector-family-call-folding.ts:buildFamilyCallFoldingPolicy` 1:1.
    pub fn build_call_folding_policy(&self) -> FamilyCallFoldingPolicy {
        let mut policy = FamilyCallFoldingPolicy::default();
        for bundle in self.families.values() {
            if bundle.domain == SelectorFamilyDomain::Funding {
                continue;
            }
            let family_sel = bundle.selector.to_ascii_lowercase();
            let Some(raw_obj) = bundle.raw_definition.as_object() else {
                continue;
            };
            if let Some(ts) = raw_obj.get("touchedScopes").and_then(DeclVal::as_object) {
                if let Some(arr) = ts.get("statelessRouters").and_then(DeclVal::as_array) {
                    for r in arr {
                        if let Some(s) = r.as_str()
                            && is_hex_address(s)
                        {
                            policy.stateless_routers.insert(s.to_ascii_lowercase());
                        }
                    }
                }
                if let Some(arr) = ts.get("wrapperTargets").and_then(DeclVal::as_array) {
                    for w in arr {
                        if let Some(s) = w.as_str()
                            && is_hex_address(s)
                        {
                            let low = s.to_ascii_lowercase();
                            policy.wrapper_targets.insert(low.clone());
                            if !family_sel.is_empty() {
                                policy
                                    .wrapper_targets_by_address
                                    .entry(low)
                                    .or_insert_with(IndexSet::new)
                                    .insert(family_sel.clone());
                            }
                        }
                    }
                }
                if let Some(arr) = ts.get("internalSubSelectors").and_then(DeclVal::as_array) {
                    for sub in arr {
                        if let Some(s) = sub.as_str()
                            && s.len() == 10
                            && s.starts_with("0x")
                            && s.as_bytes()[2..].iter().all(|b| b.is_ascii_hexdigit())
                        {
                            let low_sub = s.to_ascii_lowercase();
                            policy.all_internal_sub_selectors.insert(low_sub.clone());
                            if !family_sel.is_empty() {
                                policy
                                    .internal_sub_selectors_by_family
                                    .entry(family_sel.clone())
                                    .or_insert_with(IndexSet::new)
                                    .insert(low_sub);
                            }
                        }
                    }
                }
            }
            if let Some(ot) = raw_obj.get("oracleTouch").and_then(DeclVal::as_object)
                && let Some(arr) = ot.get("statelessRouters").and_then(DeclVal::as_array)
            {
                for r in arr {
                    if let Some(s) = r.as_str()
                        && is_hex_address(s)
                    {
                        policy.stateless_routers.insert(s.to_ascii_lowercase());
                    }
                }
            }
        }
        policy
    }
}

fn sha256_bytes_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

fn sha256_file_hex(path: &Path) -> Result<String, String> {
    let bytes = fs::read(path).map_err(|e| format!("failed to read {}: {e}", path.display()))?;
    Ok(sha256_bytes_hex(&bytes))
}

/// Extract the 8-hex-digit selector tag from `0x...`, `execution:0x...:...`, or `selector-<hex>-family`.
pub fn extract_selector_hex_tag(input: &str) -> Option<String> {
    let trimmed = input.trim().to_ascii_lowercase();
    let candidate = if let Some(rest) = trimmed.strip_prefix("0x") {
        rest
    } else if let Some(rest) = trimmed.strip_prefix("execution:0x") {
        rest.split(':').next()?
    } else if let Some(rest) = trimmed.strip_prefix("selector-") {
        rest.strip_suffix("-family")?
    } else {
        trimmed.as_str()
    };
    if candidate.len() == 8 && candidate.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(candidate.to_string())
    } else {
        None
    }
}

fn strip_non_semantic_json_fields(value: &Value) -> Value {
    let Some(map) = value.as_object() else {
        return value.clone();
    };
    let mut stripped = Map::with_capacity(map.len());
    for (k, v) in map {
        if k == "activation" || k == "meta" {
            continue;
        }
        if k == "production"
            && let Some(pm) = v.as_object()
        {
            let mut prod = Map::with_capacity(pm.len());
            for (pk, pv) in pm {
                if pk != "activation" {
                    prod.insert(pk.clone(), pv.clone());
                }
            }
            stripped.insert(k.clone(), Value::Object(prod));
            continue;
        }
        stripped.insert(k.clone(), v.clone());
    }
    Value::Object(stripped)
}

fn is_ignored_bundle_entry(name: &str) -> bool {
    matches!(
        name,
        "test" | "tests" | "fixtures" | "__tests__" | "node_modules" | ".DS_Store"
    ) || name.contains(".test.")
        || name.contains(".spec.")
        || name.contains(".tmp.")
}

/// 1:1 Rust port of `protocol-acceptance-guard-core.mjs:computeFamilyBundleSha256`.
///
/// Recursively hashes every non-test file inside `<venues_root>/selector-<hex>-family/`
/// (stripping ONLY top-level `activation` and `meta` + `production.activation` from
/// `selector-<hex>.json`, `execution.source.json`, and `identity.source.json`) PLUS
/// sibling `../production-families/selector-<hex>.production.ts` when present.
pub fn compute_family_bundle_sha256(
    selector_or_id: &str,
    venues_root: &Path,
) -> Result<String, String> {
    let Some(hex_tag) = extract_selector_hex_tag(selector_or_id) else {
        let fallback = Value::Array(vec![
            Value::String("non-selector-family".to_string()),
            Value::String(selector_or_id.to_ascii_lowercase()),
        ]);
        return Ok(sha256_bytes_hex(canonical_json_string(&fallback)?.as_bytes()));
    };
    let family_dir = venues_root.join(format!("selector-{hex_tag}-family"));
    let def_name = format!("selector-{hex_tag}.json");
    let mut items: Vec<(String, String)> = Vec::new();

    fn walk(
        dir: &Path,
        family_root: &Path,
        def_name: &str,
        items: &mut Vec<(String, String)>,
    ) -> Result<(), String> {
        if !dir.exists() {
            return Ok(());
        }
        let entries = fs::read_dir(dir)
            .map_err(|e| format!("failed to read {}: {e}", dir.display()))?;
        for entry in entries {
            let entry = entry.map_err(|e| format!("dir entry error: {e}"))?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if is_ignored_bundle_entry(&name) {
                continue;
            }
            let child = entry.path();
            let ft = entry
                .file_type()
                .map_err(|e| format!("file_type {}: {e}", child.display()))?;
            if ft.is_dir() {
                walk(&child, family_root, def_name, items)?;
            } else if ft.is_file() {
                let rel = child
                    .strip_prefix(family_root)
                    .map_err(|e| format!("strip_prefix: {e}"))?
                    .to_string_lossy()
                    .replace('\\', "/");
                if rel == def_name || rel == "execution.source.json" || rel == "identity.source.json"
                {
                    let raw_text = fs::read_to_string(&child)
                        .map_err(|e| format!("failed to read {}: {e}", child.display()))?;
                    if let Ok(parsed) = serde_json::from_str::<Value>(&raw_text) {
                        let stripped = strip_non_semantic_json_fields(&parsed);
                        let cjson = canonical_json_string(&stripped)?;
                        items.push((format!("family/{rel}"), sha256_bytes_hex(cjson.as_bytes())));
                        continue;
                    }
                }
                items.push((format!("family/{rel}"), sha256_file_hex(&child)?));
            }
        }
        Ok(())
    }

    walk(&family_dir, &family_dir, &def_name, &mut items)?;
    if let Some(venues_parent) = venues_root.parent() {
        let prod_wrapper = venues_parent
            .join("production-families")
            .join(format!("selector-{hex_tag}.production.ts"));
        if prod_wrapper.is_file() {
            items.push((
                format!("production/selector-{hex_tag}.production.ts"),
                sha256_file_hex(&prod_wrapper)?,
            ));
        }
    }
    items.sort_by(|a, b| a.0.cmp(&b.0));

    let items_json = Value::Array(
        items
            .into_iter()
            .map(|(k, h)| Value::Array(vec![Value::String(k), Value::String(h)]))
            .collect(),
    );
    let payload = Value::Array(vec![
        Value::String("family-bundle-v1".to_string()),
        Value::String(hex_tag),
        items_json,
    ]);
    Ok(sha256_bytes_hex(canonical_json_string(&payload)?.as_bytes()))
}

/// 1:1 Rust port of `protocol-acceptance-guard-core.mjs:computeIndependentProgramHash`.
pub fn compute_independent_program_hash_from_dir(
    family_dir: &Path,
    program_file: &str,
    compiled_program_key: &str,
) -> Result<String, String> {
    if program_file.starts_with("inline-credit:") {
        let dir_name = family_dir
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| "invalid family dir".to_string())?;
        let hex_tag = extract_selector_hex_tag(dir_name)
            .ok_or_else(|| format!("expected selector-<hex>-family dir: {dir_name}"))?;
        let def_path = family_dir.join(format!("selector-{hex_tag}.json"));
        let raw_text = fs::read_to_string(&def_path)
            .map_err(|e| format!("failed to read {}: {e}", def_path.display()))?;
        #[derive(Serialize, Deserialize)]
        #[serde(untagged)]
        enum OrderedJson {
            Null,
            Bool(bool),
            Number(serde_json::Number),
            String(String),
            Array(Vec<OrderedJson>),
            Object(IndexMap<String, OrderedJson>),
        }
        let mut parsed: OrderedJson = serde_json::from_str(&raw_text)
            .map_err(|e| format!("invalid json {}: {e}", def_path.display()))?;
        let OrderedJson::Object(ref mut semantic_def) = parsed else {
            return Err("invalid credit def".to_string());
        };
        semantic_def.shift_remove("activation");
        let semantic_json = serde_json::to_string(&parsed)
            .map_err(|e| format!("serialize credit def: {e}"))?;
        let parts = [
            sha256_bytes_hex(semantic_json.as_bytes()),
            program_file.to_string(),
            compiled_program_key.to_string(),
        ];
        return Ok(sha256_bytes_hex(parts.join(":").as_bytes()));
    }
    let full = family_dir.join("programs").join(program_file);
    if !full.is_file() {
        return Err(format!("missing program file {}", full.display()));
    }
    let mut parts = vec![sha256_file_hex(&full)?, compiled_program_key.to_string()];
    for rel in ["identity.source.json", "execution.source.json"] {
        let src_path = family_dir.join(rel);
        if src_path.is_file() {
            parts.push(format!("{rel}:{}", sha256_file_hex(&src_path)?));
        }
    }
    Ok(sha256_bytes_hex(parts.join(":").as_bytes()))
}

/// 1:1 Rust port of `package-manual-live-release.mjs:940` (`sourceBundleSha256` / `l1FamilyFingerprint`).
pub fn compute_release_source_bundle_sha256(files: &[(String, String)]) -> Result<String, String> {
    let mut runtime_files: Vec<(&str, &str)> = files
        .iter()
        .filter(|(name, _)| name.starts_with("runtime/"))
        .map(|(n, h)| (n.as_str(), h.as_str()))
        .collect();
    runtime_files.sort_by(|a, b| a.0.cmp(b.0));
    let json_arr = Value::Array(
        runtime_files
            .into_iter()
            .map(|(n, h)| {
                Value::Array(vec![
                    Value::String(n.to_string()),
                    Value::String(h.to_string()),
                ])
            })
            .collect(),
    );
    let serialized = serde_json::to_string(&json_arr)
        .map_err(|e| format!("failed to serialize release runtime files: {e}"))?;
    Ok(sha256_bytes_hex(serialized.as_bytes()))
}

/// Compute `selectorNativeProgramKey(normalized_program)` matching `selector-native-definition.ts:1372`.
pub fn selector_native_program_key_from_json(raw_program: &Value) -> Result<String, String> {
    let normalized = normalize_program_json(raw_program)?;
    let canon: CanonicalVal = json_to_canonical(&normalized)?;
    let digest = hash_canonical(&canon)?;
    Ok(format!("parameters:{digest}"))
}

fn normalize_program_json(raw_program: &Value) -> Result<Value, String> {
    let Some(map) = raw_program.as_object() else {
        return Err("selector-native program must be an object".to_string());
    };
    let mut semantic = Map::with_capacity(map.len());
    for (k, v) in map {
        if k == "meta" {
            continue;
        }
        semantic.insert(k.clone(), v.clone());
    }
    if let Some(binding_val) = semantic.get("binding") {
        let Some(bm) = binding_val.as_object() else {
            return Err("selector-native program binding must be an object".to_string());
        };
        let mut merged = Map::new();
        merged.insert("facts".to_string(), Value::Object(Map::new()));
        merged.insert("descriptor".to_string(), Value::Object(Map::new()));
        for (k, v) in bm {
            merged.insert(k.clone(), v.clone());
        }
        semantic.insert("binding".to_string(), Value::Object(merged));
    }
    if let Some(proj_val) = semantic.get("projection") {
        let Some(pm) = proj_val.as_object() else {
            return Err("selector-native program projection must be an object".to_string());
        };
        let mut merged = Map::new();
        merged.insert("facts".to_string(), Value::Object(Map::new()));
        for (k, v) in pm {
            merged.insert(k.clone(), v.clone());
        }
        semantic.insert("projection".to_string(), Value::Object(merged));
    }
    if let Some(routes_val) = semantic.get("routes") {
        let Some(rm) = routes_val.as_object() else {
            return Err("selector-native program routes must be an object".to_string());
        };
        let mut merged = Map::new();
        merged.insert(
            "target".to_string(),
            Value::String("$descriptor.target".to_string()),
        );
        for (k, v) in rm {
            merged.insert(k.clone(), v.clone());
        }
        semantic.insert("routes".to_string(), Value::Object(merged));
    }
    Ok(Value::Object(semantic))
}

const PROGRAM_FIELDS: [&str; 23] = [
    "type",
    "projection",
    "parameters",
    "payment",
    "values",
    "resourceValues",
    "binding",
    "routes",
    "context",
    "state",
    "checks",
    "execution",
    "math",
    "runtimeMath",
    "quoteOutput",
    "runtimeEvidence",
    "observations",
    "receiptChecks",
    "dependencies",
    "refreshPolicy",
    "sourceRefreshPolicy",
    "surplusFlow",
    "ethCall",
];

fn load_optional_json_decl(path: &Path) -> Result<Option<DeclVal>, String> {
    if !path.is_file() {
        return Ok(None);
    }
    let text = fs::read_to_string(path)
        .map_err(|e| format!("failed to read {}: {e}", path.display()))?;
    let val: Value = serde_json::from_str(&text)
        .map_err(|e| format!("invalid json {}: {e}", path.display()))?;
    Ok(Some(json_to_decl(&val)))
}

fn load_single_family_dir(
    family_dir: &Path,
    venues_root: &Path,
) -> Result<SelectorNativeFamilyBundle, String> {
    let dir_name = family_dir
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "invalid family directory name".to_string())?;
    let hex_tag = extract_selector_hex_tag(dir_name)
        .ok_or_else(|| format!("invalid selector family dir name: {dir_name}"))?;
    let def_path = family_dir.join(format!("selector-{hex_tag}.json"));
    let def_text = fs::read_to_string(&def_path)
        .map_err(|e| format!("missing family definition {}: {e}", def_path.display()))?;
    let def_json: Value = serde_json::from_str(&def_text)
        .map_err(|e| format!("invalid family JSON {}: {e}", def_path.display()))?;
    let def_obj = def_json
        .as_object()
        .ok_or_else(|| format!("family JSON root must be object: {}", def_path.display()))?;
    let raw_decl = json_to_decl(&def_json);

    let format = def_obj
        .get("format")
        .and_then(Value::as_str)
        .unwrap_or("selector-family/v2")
        .to_string();
    if format != "selector-family/v2" {
        return Err(format!("unsupported selector-family format {format} in {dir_name}"));
    }
    let selector_raw = def_obj
        .get("selector")
        .and_then(Value::as_str)
        .ok_or_else(|| format!("missing selector in {dir_name}"))?;
    let signature = def_obj
        .get("signature")
        .and_then(Value::as_str)
        .ok_or_else(|| format!("missing signature in {dir_name}"))?;
    let ident = selector_family_identity(signature, Some(selector_raw))?;
    if ident.selector != format!("0x{hex_tag}") {
        return Err(format!(
            "directory selector 0x{hex_tag} differs from definition selector {}",
            ident.selector
        ));
    }
    let domain_str = def_obj
        .get("domain")
        .and_then(Value::as_str)
        .unwrap_or("swap");
    let domain = SelectorFamilyDomain::parse(domain_str)?;

    let act_obj = def_obj
        .get("activation")
        .and_then(Value::as_object)
        .or_else(|| {
            def_obj
                .get("production")
                .and_then(Value::as_object)
                .and_then(|p| p.get("activation"))
                .and_then(Value::as_object)
        });
    let activation = if let Some(am) = act_obj {
        let enabled = am
            .get("enabled")
            .and_then(Value::as_bool)
            .ok_or_else(|| format!("activation.enabled must be bool in {dir_name}"))?;
        let env_key = am
            .get("envKey")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("activation.envKey must be string in {dir_name}"))?
            .to_string();
        Some(FamilyActivationSpec { enabled, env_key })
    } else {
        None
    };

    let unsupported_reason = def_obj
        .get("unsupportedReason")
        .and_then(Value::as_str)
        .map(|s| s.to_string());

    let semantic_digest = compute_family_bundle_sha256(&ident.selector, venues_root)?;
    let touched_json = load_optional_json_decl(&family_dir.join("touched.json"))?;
    let execution_source = load_optional_json_decl(&family_dir.join("execution.source.json"))?;
    let identity_source = load_optional_json_decl(&family_dir.join("identity.source.json"))?;
    let edge_discovery = load_optional_json_decl(&family_dir.join("edge-discovery.json"))?;

    // Load programs/*.program.json files (sorted lexicographically, matching JS localeCompare on ASCII).
    let mut program_sources: BTreeMap<String, DeclVal> = BTreeMap::new();
    let mut enabled_program_files: Vec<(String, String)> = Vec::new();
    let programs_dir = family_dir.join("programs");
    if programs_dir.is_dir() {
        let mut pfiles = Vec::new();
        for entry in fs::read_dir(&programs_dir)
            .map_err(|e| format!("failed to read {}: {e}", programs_dir.display()))?
        {
            let entry = entry.map_err(|e| format!("dir entry: {e}"))?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.ends_with(".program.json") {
                pfiles.push(name);
            }
        }
        pfiles.sort();
        for name in pfiles {
            let full = programs_dir.join(&name);
            let txt = fs::read_to_string(&full)
                .map_err(|e| format!("read {}: {e}", full.display()))?;
            let val: Value = serde_json::from_str(&txt)
                .map_err(|e| format!("parse {}: {e}", full.display()))?;
            let decl = json_to_decl(&val);
            let pid = val
                .as_object()
                .and_then(|m| m.get("id"))
                .and_then(Value::as_str)
                .map(|s| s.to_string())
                .unwrap_or_else(|| name.trim_end_matches(".program.json").to_string());
            let enabled = val
                .as_object()
                .and_then(|m| m.get("enabled"))
                .and_then(Value::as_bool)
                .unwrap_or(true);
            program_sources.insert(name.clone(), decl);
            if enabled {
                enabled_program_files.push((name, pid));
            }
        }
    }

    // Collect compiled programs from `selector-<hex>.json` (either `programs` array or inline shorthand).
    // For `domain == "credit"`, match `selectorNativeCreditExecutionDefinition`: compute
    // `selectorCreditPolicyFingerprint = hashCanonical({ credit, pricing })` and inject it into
    // each program's `values.constants` before computing `selectorNativeProgramKey`.
    let credit_policy_digest: Option<String> = if domain == SelectorFamilyDomain::Credit {
        let mut policy_obj = Map::new();
        if let Some(c) = def_obj.get("credit") {
            policy_obj.insert("credit".to_string(), c.clone());
        }
        if let Some(p) = def_obj.get("pricing") {
            policy_obj.insert("pricing".to_string(), p.clone());
        }
        let canon = json_to_canonical(&Value::Object(policy_obj))?;
        Some(hash_canonical(&canon)?)
    } else {
        None
    };

    let raw_programs: Vec<Value> = if domain == SelectorFamilyDomain::Funding {
        Vec::new()
    } else if let Some(arr) = def_obj.get("programs").and_then(Value::as_array) {
        arr.clone()
    } else {
        let mut inline_obj = Map::new();
        for field in PROGRAM_FIELDS {
            if let Some(v) = def_obj.get(field) {
                inline_obj.insert(field.to_string(), v.clone());
            }
        }
        if inline_obj.is_empty() {
            Vec::new()
        } else {
            vec![Value::Object(inline_obj)]
        }
    };

    let mut programs = Vec::with_capacity(raw_programs.len());
    let mut exec_idx = 0usize;
    for (idx, raw_p) in raw_programs.iter().enumerate() {
        let p_type = raw_p
            .as_object()
            .and_then(|m| m.get("type"))
            .and_then(Value::as_str)
            .map(|s| s.to_string());
        let mut normalized_raw = normalize_program_json(raw_p)?;
        if let Some(ref policy_digest) = credit_policy_digest
            && let Some(pm) = normalized_raw.as_object_mut()
        {
            let values_entry = pm
                .entry("values".to_string())
                .or_insert_with(|| Value::Object(Map::new()));
            if let Some(vm) = values_entry.as_object_mut() {
                let consts_entry = vm
                    .entry("constants".to_string())
                    .or_insert_with(|| Value::Object(Map::new()));
                if let Some(cm) = consts_entry.as_object_mut() {
                    cm.insert(
                        "selectorCreditPolicyFingerprint".to_string(),
                        Value::String(policy_digest.clone()),
                    );
                }
            }
        }
        let program_key = selector_native_program_key_from_json(&normalized_raw)?;
        let is_identity = p_type.as_deref() == Some("independentIdentity");
        let (program_file, program_id, program_hash) = if is_identity {
            (None, format!("identity-{idx}"), None)
        } else if domain == SelectorFamilyDomain::Credit {
            let pfile = format!("inline-credit:{exec_idx}");
            let pid = raw_p
                .as_object()
                .and_then(|m| m.get("id"))
                .and_then(Value::as_str)
                .map(|s| s.to_string())
                .unwrap_or_else(|| format!("{hex_tag}-credit-{exec_idx}"));
            let phash = if edge_discovery.is_some() {
                Some(compute_independent_program_hash_from_dir(
                    family_dir,
                    &pfile,
                    &program_key,
                )?)
            } else {
                None
            };
            exec_idx += 1;
            (Some(pfile), pid, phash)
        } else if let Some((pfile, pid)) = enabled_program_files.get(exec_idx) {
            let phash = compute_independent_program_hash_from_dir(
                family_dir,
                pfile,
                &program_key,
            )?;
            exec_idx += 1;
            (Some(pfile.clone()), pid.clone(), Some(phash))
        } else {
            let pid = format!("program-{exec_idx}");
            exec_idx += 1;
            (None, pid, None)
        };
        programs.push(LoadedSelectorProgram {
            program_id,
            program_file,
            program_type: p_type,
            program_key,
            program_hash,
            raw: json_to_decl(&normalized_raw),
        });
    }

    Ok(SelectorNativeFamilyBundle {
        selector: ident.selector,
        selector_hex: hex_tag,
        signature: ident.signature,
        family_id: ident.family_id,
        domain,
        format,
        family_dir: family_dir.to_path_buf(),
        activation,
        unsupported_reason,
        semantic_digest,
        raw_definition: raw_decl,
        touched_json,
        execution_source,
        identity_source,
        edge_discovery,
        programs,
        program_sources,
    })
}
