//! Read-only verified loaders for `edge-touch-bindings.ndjson.gz`, `claim-bindings.json`,
//! and `claim-touch-bindings.ndjson.gz`.
//!
//! 1:1 port of the online read-only halves of:
//! - `listener/src/searcher/parquet-edge-touch-bindings.ts` (`loadVerifiedTouchBindingsTableSync`)
//! - `listener/src/searcher/sql-claim-tables.ts` (`loadVerifiedClaimBindingStoreSync`,
//!   `loadVerifiedClaimTouchBindingsTableSync`)
//! - `listener/src/searcher/sql-live-intake.ts` (`scopeLoadedTouchBindingsToEdges`)
//! - `listener/src/searcher/sql-oracle-touch-dependencies.ts` (`isEvmPrecompileAddress`)

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::Path;

use alloy_primitives::Address;
use flate2::read::GzDecoder;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

use crate::ready::canonical::{
    format_addr_lower, is_hex_bytes, is_hex_digest64, is_hex_selector, is_hex_word64,
    parse_eth_address, sha256_hex,
};

/// Maximum gunzipped byte length permitted for a touch bindings table (512 MiB).
pub const MAX_TOUCH_BINDINGS_UNZIPPED_BYTES: usize = 512 * 1024 * 1024;

pub const EDGE_TOUCH_BINDINGS_FORMAT: &str = "parquet-edge-touch-bindings/v2";
pub const CLAIM_BINDINGS_FORMAT: &str = "claim-bindings/v1";
pub const CLAIM_TOUCH_BINDINGS_FORMAT: &str = "claim-touch-bindings/v2";
pub const TOUCH_BINDINGS_SCHEMA_VERSION: u32 = 2;
pub const TOUCH_BINDINGS_SEMANTICS: &str = "per-family-declarative-v2";

/// Activity trigger kind declared on a pool leg or extra touch dependency (`PoolActivityRule["on"]`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub enum ActivityKind {
    #[serde(rename = "call-target")]
    CallTarget,
    #[serde(rename = "log-emitter")]
    LogEmitter,
    #[serde(rename = "rate-oracle-emitter")]
    RateOracleEmitter,
    #[serde(rename = "asset-transfer-endpoint")]
    AssetTransferEndpoint,
    #[serde(rename = "pool-id-event")]
    PoolIdEvent,
    #[serde(rename = "asset-scoped-pool")]
    AssetScopedPool,
    #[serde(rename = "oracle")]
    Oracle,
}

impl ActivityKind {
    pub fn parse_str(s: &str) -> Result<Self, String> {
        match s {
            "call-target" => Ok(Self::CallTarget),
            "log-emitter" => Ok(Self::LogEmitter),
            "rate-oracle-emitter" => Ok(Self::RateOracleEmitter),
            "asset-transfer-endpoint" => Ok(Self::AssetTransferEndpoint),
            "pool-id-event" => Ok(Self::PoolIdEvent),
            "asset-scoped-pool" => Ok(Self::AssetScopedPool),
            "oracle" => Ok(Self::Oracle),
            other => Err(format!("unknown PoolActivityRule kind: {other}")),
        }
    }
}

/// Pool refresh trigger rule (`PoolActivityRule` in `pool-leg-refresh.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PoolActivityRule {
    pub on: Vec<ActivityKind>,
    #[serde(default)]
    pub assets: Vec<Address>,
}

/// Extra pool/dependency touch entry (`SqlExtraPoolTouch`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlExtraPoolTouch {
    pub pool_address: Address,
    pub pool_id: Option<String>,
    pub pool_namespace: Option<String>,
    pub activity: Option<PoolActivityRule>,
}

/// Dynamic binding verification check recorded on a touch binding row (`bc`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DynamicTouchBindingCheck {
    pub contract: Address,
    pub calldata: String,
    pub expected_word: String,
}

/// Header line (line 1) of `edge-touch-bindings.ndjson.gz`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EdgeTouchBindingsHeader {
    pub format: String,
    pub schema_version: u32,
    pub binding_semantics: String,
    pub engine_fingerprint: String,
    pub touched_digest_by_selector: BTreeMap<String, String>,
    pub chain_id: Option<u64>,
    pub anchor_block_hash: Option<String>,
    pub source_edges_sha256: String,
    pub from_block: u64,
    pub to_block: u64,
    pub row_count: usize,
    pub bound_edge_count: usize,
    #[serde(default)]
    pub quarantined_edge_count: usize,
    pub total_extra_touches: usize,
    pub total_extra_resource_keys: usize,
}

/// Verification options for `load_verified_edge_touch_bindings`.
#[derive(Debug, Clone, Default)]
pub struct EdgeTouchBindingsVerifyOptions {
    pub expected_sha256: Option<String>,
    pub enforce_source_edges_sha256: Option<String>,
    pub enforce_engine_fingerprint: Option<String>,
    pub enforce_touched_digest_by_selector: Option<BTreeMap<String, String>>,
    pub enforce_chain_id: Option<u64>,
    pub enforce_anchor_block_hash: Option<String>,
    pub require_anchor_block_hash: bool,
}

/// Verified in-memory `edge-touch-bindings.ndjson.gz` table (`LoadedTouchBindingsTable`).
#[derive(Debug, Clone)]
pub struct EdgeTouchBindingsTable {
    pub header: EdgeTouchBindingsHeader,
    pub sha256: String,
    pub seen_edge_keys: HashSet<String>,
    pub quarantined_edge_keys: BTreeSet<String>,
    pub sql_extra_pool_touches: HashMap<String, Vec<SqlExtraPoolTouch>>,
    pub sql_extra_resource_keys: HashMap<String, Vec<String>>,
    pub dynamic_binding_checks: HashMap<String, Vec<DynamicTouchBindingCheck>>,
}

impl EdgeTouchBindingsTable {
    /// Exact port of `scopeLoadedTouchBindingsToEdges` (`sql-live-intake.ts:L81`).
    pub fn scope_to_edges(&self, allowed_edge_ids: &HashSet<String>) -> Self {
        let seen_edge_keys: HashSet<String> = self
            .seen_edge_keys
            .iter()
            .filter(|k| allowed_edge_ids.contains(*k))
            .cloned()
            .collect();
        let quarantined_edge_keys: BTreeSet<String> = self
            .quarantined_edge_keys
            .iter()
            .filter(|k| allowed_edge_ids.contains(*k))
            .cloned()
            .collect();
        let sql_extra_pool_touches: HashMap<String, Vec<SqlExtraPoolTouch>> = self
            .sql_extra_pool_touches
            .iter()
            .filter(|(k, _)| allowed_edge_ids.contains(*k))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let sql_extra_resource_keys: HashMap<String, Vec<String>> = self
            .sql_extra_resource_keys
            .iter()
            .filter(|(k, _)| allowed_edge_ids.contains(*k))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let dynamic_binding_checks: HashMap<String, Vec<DynamicTouchBindingCheck>> = self
            .dynamic_binding_checks
            .iter()
            .filter(|(k, _)| allowed_edge_ids.contains(*k))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        Self {
            header: self.header.clone(),
            sha256: self.sha256.clone(),
            seen_edge_keys,
            quarantined_edge_keys,
            sql_extra_pool_touches,
            sql_extra_resource_keys,
            dynamic_binding_checks,
        }
    }
}

#[derive(Deserialize)]
struct RawSerializedEdgeTouchEntry {
    a: String,
    #[serde(default)]
    p: Option<String>,
    #[serde(default)]
    n: Option<String>,
    o: Vec<String>,
    #[serde(default)]
    t: Vec<String>,
}

#[derive(Deserialize)]
struct RawDynamicBindingCheck {
    a: String,
    d: String,
    e: String,
}

#[derive(Deserialize)]
struct RawSerializedEdgeTouchRow {
    v: u32,
    k: String,
    #[serde(default)]
    q: Option<bool>,
    #[serde(default)]
    t: Vec<RawSerializedEdgeTouchEntry>,
    #[serde(default)]
    r: Vec<String>,
    #[serde(default)]
    bc: Vec<RawDynamicBindingCheck>,
}

struct ParsedEdgeTouchRow {
    key: String,
    quarantined: bool,
    touches: Vec<SqlExtraPoolTouch>,
    resources: Vec<String>,
    checks: Vec<DynamicTouchBindingCheck>,
}

/// Decompresses a gzipped or plain byte buffer with a strict upper bound (`max_output`).
pub fn gunzip_bounded(raw: &[u8], max_output: usize) -> Result<Vec<u8>, String> {
    if raw.len() >= 2 && raw[0] == 0x1f && raw[1] == 0x8b {
        let mut decoder = GzDecoder::new(raw);
        let mut out = Vec::with_capacity(raw.len().saturating_mul(4).min(max_output));
        let limit = u64::try_from(max_output.saturating_add(1)).unwrap_or(u64::MAX);
        (&mut decoder)
            .take(limit)
            .read_to_end(&mut out)
            .map_err(|e| format!("gzip decompression failed: {e}"))?;
        if out.len() > max_output {
            return Err(format!(
                "decompressed payload exceeds limit ({max_output} bytes)"
            ));
        }
        Ok(out)
    } else {
        if raw.len() > max_output {
            return Err(format!("payload exceeds limit ({max_output} bytes)"));
        }
        Ok(raw.to_vec())
    }
}

/// Fail-closed loader for `edge-touch-bindings.ndjson.gz`
/// (exact port of `loadVerifiedTouchBindingsTableSync`).
pub fn load_verified_edge_touch_bindings(
    file_path: &Path,
    opts: &EdgeTouchBindingsVerifyOptions,
) -> Result<EdgeTouchBindingsTable, String> {
    if !file_path.is_file() {
        return Err(format!(
            "missing touch bindings table at {}",
            file_path.display()
        ));
    }
    let raw_bytes = fs::read(file_path)
        .map_err(|e| format!("failed to read '{}': {e}", file_path.display()))?;
    let actual_sha256 = sha256_hex(&raw_bytes);
    if let Some(exp) = &opts.expected_sha256 {
        if !is_hex_digest64(exp, true) || actual_sha256 != exp.to_ascii_lowercase() {
            return Err(format!(
                "touch bindings SHA-256 mismatch for {}: expected={}, actual={}",
                file_path.display(),
                exp,
                actual_sha256
            ));
        }
    }

    let plain = gunzip_bounded(&raw_bytes, MAX_TOUCH_BINDINGS_UNZIPPED_BYTES)?;
    let text = std::str::from_utf8(&plain)
        .map_err(|e| format!("invalid UTF-8 in touch bindings {}: {e}", file_path.display()))?;
    let first_nl = text
        .find('\n')
        .ok_or_else(|| format!("malformed touch bindings table header in {}", file_path.display()))?;
    if first_nl == 0 {
        return Err(format!(
            "malformed touch bindings table header in {}",
            file_path.display()
        ));
    }
    let header: EdgeTouchBindingsHeader = serde_json::from_str(&text[..first_nl]).map_err(|e| {
        format!(
            "failed to parse touch bindings header in {}: {e}",
            file_path.display()
        )
    })?;

    if header.format != EDGE_TOUCH_BINDINGS_FORMAT {
        return Err(format!(
            "unexpected touch bindings format in {} (got {})",
            file_path.display(),
            header.format
        ));
    }
    if header.schema_version != TOUCH_BINDINGS_SCHEMA_VERSION {
        return Err(format!(
            "unexpected touch bindings schemaVersion in {} (expected {}, got {})",
            file_path.display(),
            TOUCH_BINDINGS_SCHEMA_VERSION,
            header.schema_version
        ));
    }
    if header.binding_semantics != TOUCH_BINDINGS_SEMANTICS {
        return Err(format!(
            "invalid touch bindings v2 bindingSemantics in {}",
            file_path.display()
        ));
    }
    if !is_hex_digest64(&header.engine_fingerprint, true) {
        return Err(format!(
            "invalid touch bindings v2 engineFingerprint in {}",
            file_path.display()
        ));
    }
    for (sel, dig) in &header.touched_digest_by_selector {
        if !is_hex_selector(sel, true) || !is_hex_digest64(dig, true) {
            return Err(format!(
                "malformed touchedDigestBySelector entry ({sel}) in {}",
                file_path.display()
            ));
        }
    }
    let expected_chain = opts.enforce_chain_id.unwrap_or(1);
    match header.chain_id {
        Some(cid) if cid == expected_chain => {}
        Some(cid) => {
            return Err(format!(
                "touch bindings chainId ({cid}) differs from expected ({expected_chain}) in {}",
                file_path.display()
            ));
        }
        None if opts.enforce_chain_id.is_some() => {
            return Err(format!(
                "touch bindings missing required chainId ({expected_chain}) in {}",
                file_path.display()
            ));
        }
        None => {}
    }
    if let Some(ah) = &header.anchor_block_hash {
        if !is_hex_word64(ah, true) {
            return Err(format!(
                "malformed touch bindings anchorBlockHash in {}",
                file_path.display()
            ));
        }
    }
    if let Some(exp_ah) = &opts.enforce_anchor_block_hash {
        match &header.anchor_block_hash {
            Some(actual_ah) => {
                if !actual_ah.eq_ignore_ascii_case(exp_ah) {
                    return Err(format!(
                        "touch bindings anchorBlockHash ({actual_ah}) differs from expected ({exp_ah}) in {}",
                        file_path.display()
                    ));
                }
            }
            None if opts.require_anchor_block_hash => {
                return Err(format!(
                    "touch bindings missing required anchorBlockHash ({exp_ah}) in {}",
                    file_path.display()
                ));
            }
            None => {}
        }
    }
    if let Some(exp_edges) = &opts.enforce_source_edges_sha256 {
        if !header.source_edges_sha256.eq_ignore_ascii_case(exp_edges) {
            return Err(format!(
                "touch bindings sourceEdgesSha256 ({}) differs from expected ({exp_edges})",
                header.source_edges_sha256
            ));
        }
    }
    if let Some(exp_fp) = &opts.enforce_engine_fingerprint {
        if !header.engine_fingerprint.eq_ignore_ascii_case(exp_fp) {
            return Err(format!(
                "touch bindings engineFingerprint ({}) differs from expected ({exp_fp})",
                header.engine_fingerprint
            ));
        }
    }
    if let Some(exp_digests) = &opts.enforce_touched_digest_by_selector {
        for (sel, exp_dig) in exp_digests {
            let low_sel = sel.to_ascii_lowercase();
            let actual = header
                .touched_digest_by_selector
                .get(&low_sel)
                .map(String::as_str);
            if actual.map(str::to_ascii_lowercase).as_deref()
                != Some(exp_dig.to_ascii_lowercase().as_str())
            {
                return Err(format!(
                    "touch bindings touchedDigest mismatch for {sel} in {}",
                    file_path.display()
                ));
            }
        }
    }

    let lines: Vec<&str> = text[first_nl + 1..]
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();

    let parsed_rows: Result<Vec<ParsedEdgeTouchRow>, String> = lines
        .par_iter()
        .map(|line| parse_edge_touch_row(line))
        .collect();
    let parsed_rows = parsed_rows?;

    let mut seen_edge_keys = HashSet::with_capacity(parsed_rows.len());
    let mut quarantined_edge_keys = BTreeSet::new();
    let mut sql_extra_pool_touches = HashMap::new();
    let mut sql_extra_resource_keys = HashMap::new();
    let mut dynamic_binding_checks = HashMap::new();

    for row in parsed_rows {
        if !seen_edge_keys.insert(row.key.clone()) {
            return Err(format!("duplicate touch binding key: {}", row.key));
        }
        if row.quarantined {
            quarantined_edge_keys.insert(row.key.clone());
        }
        if !row.touches.is_empty() {
            sql_extra_pool_touches.insert(row.key.clone(), row.touches);
        }
        if !row.resources.is_empty() {
            sql_extra_resource_keys.insert(row.key.clone(), row.resources);
        }
        if !row.checks.is_empty() {
            dynamic_binding_checks.insert(row.key.clone(), row.checks);
        }
    }

    if seen_edge_keys.len() != header.row_count {
        return Err(format!(
            "touch bindings row count mismatch ({} !== {})",
            seen_edge_keys.len(),
            header.row_count
        ));
    }

    Ok(EdgeTouchBindingsTable {
        header,
        sha256: actual_sha256,
        seen_edge_keys,
        quarantined_edge_keys,
        sql_extra_pool_touches,
        sql_extra_resource_keys,
        dynamic_binding_checks,
    })
}

fn parse_edge_touch_row(line: &str) -> Result<ParsedEdgeTouchRow, String> {
    let raw: RawSerializedEdgeTouchRow =
        serde_json::from_str(line).map_err(|e| format!("invalid touch binding row JSON: {e}"))?;
    if raw.v != TOUCH_BINDINGS_SCHEMA_VERSION {
        return Err(format!(
            "legacy/unversioned touch binding row rejected (expected v={}, got {})",
            TOUCH_BINDINGS_SCHEMA_VERSION, raw.v
        ));
    }
    if raw.k.is_empty() {
        return Err("empty touch binding row key".into());
    }
    let mut touches = Vec::with_capacity(raw.t.len());
    for entry in raw.t {
        let addr = parse_eth_address(&entry.a)?;
        if addr == Address::ZERO {
            return Err(format!("zero touch entry address for {}", raw.k));
        }
        if entry.o.is_empty() {
            return Err(format!("empty touch entry activity.on for {}", raw.k));
        }
        let mut on = Vec::with_capacity(entry.o.len());
        for kind_str in &entry.o {
            on.push(ActivityKind::parse_str(kind_str)?);
        }
        let mut assets = Vec::with_capacity(entry.t.len());
        for tok_str in &entry.t {
            assets.push(parse_eth_address(tok_str)?);
        }
        touches.push(SqlExtraPoolTouch {
            pool_address: addr,
            pool_id: entry.p,
            pool_namespace: entry.n,
            activity: Some(PoolActivityRule { on, assets }),
        });
    }

    let mut checks = Vec::with_capacity(raw.bc.len());
    for c in raw.bc {
        let contract = parse_eth_address(&c.a)?;
        if contract == Address::ZERO {
            return Err(format!("zero dynamic binding check address for {}", raw.k));
        }
        if c.d.len() < 10 || !is_hex_bytes(&c.d, 131_074, true) {
            return Err(format!("invalid dynamic binding check calldata for {}", raw.k));
        }
        if !is_hex_word64(&c.e, true) {
            return Err(format!(
                "invalid dynamic binding check expectedWord for {}",
                raw.k
            ));
        }
        checks.push(DynamicTouchBindingCheck {
            contract,
            calldata: c.d.to_ascii_lowercase(),
            expected_word: c.e.to_ascii_lowercase(),
        });
    }

    Ok(ParsedEdgeTouchRow {
        key: raw.k,
        quarantined: raw.q == Some(true),
        touches,
        resources: raw.r,
        checks,
    })
}

/// Entry inside `acceptance/claim-bindings.json` (`ClaimBindingEntry`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimBindingEntry {
    pub claim_instance_key: String,
    pub selector: String,
    pub target: String,
    pub token_out: String,
    pub program_key: String,
    pub program_id: String,
    pub program_hash: String,
    pub side_key: String,
    #[serde(default)]
    pub other_tokens: Vec<String>,
    #[serde(default)]
    pub metadata: serde_json::Value,
    pub action_group_key: String,
    pub anchor_block_hash: String,
    pub template_code_hash: Option<String>,
}

/// Document schema of `acceptance/claim-bindings.json` (`ClaimBindingStoreDocument`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimBindingStoreDocument {
    pub format: String,
    pub chain_id: u64,
    pub anchor_block: u64,
    pub anchor_block_hash: String,
    pub source_claims_sha256: String,
    pub entries: BTreeMap<String, ClaimBindingEntry>,
}

/// Verified `claim-bindings.json` store.
#[derive(Debug, Clone)]
pub struct LoadedClaimBindingStore {
    pub doc: ClaimBindingStoreDocument,
    pub sha256: String,
}

/// Fail-closed loader for `claim-bindings.json` (`loadVerifiedClaimBindingStoreSync`).
pub fn load_verified_claim_binding_store(
    file_path: &Path,
    expected_sha256: Option<&str>,
    enforce_source_claims_sha256: Option<&str>,
    enforce_anchor_block_hash: Option<&str>,
) -> Result<LoadedClaimBindingStore, String> {
    let bytes = fs::read(file_path)
        .map_err(|e| format!("failed to read claim bindings '{}': {e}", file_path.display()))?;
    let digest = sha256_hex(&bytes);
    if let Some(exp) = expected_sha256 {
        if !is_hex_digest64(exp, true) || digest != exp.to_ascii_lowercase() {
            return Err(format!(
                "claim-bindings digest mismatch for {}: expected={exp}, actual={digest}",
                file_path.display()
            ));
        }
    }
    let parsed: ClaimBindingStoreDocument = serde_json::from_slice(&bytes)
        .map_err(|e| format!("invalid claim-bindings JSON in {}: {e}", file_path.display()))?;
    if parsed.format != CLAIM_BINDINGS_FORMAT {
        return Err(format!("unsupported claim-bindings format: {}", parsed.format));
    }
    if parsed.chain_id != 1 {
        return Err(format!("unsupported claim-bindings chainId: {}", parsed.chain_id));
    }
    if !is_hex_word64(&parsed.anchor_block_hash, true) {
        return Err("claim-bindings missing valid anchorBlockHash".into());
    }
    if !is_hex_digest64(&parsed.source_claims_sha256, true) {
        return Err("claim-bindings missing valid sourceClaimsSha256".into());
    }
    if let Some(exp_src) = enforce_source_claims_sha256 {
        if !parsed.source_claims_sha256.eq_ignore_ascii_case(exp_src) {
            return Err(format!(
                "claim-bindings sourceClaimsSha256 ({}) differs from expected ({exp_src})",
                parsed.source_claims_sha256
            ));
        }
    }
    if let Some(exp_ah) = enforce_anchor_block_hash {
        if !parsed.anchor_block_hash.eq_ignore_ascii_case(exp_ah) {
            return Err(format!(
                "claim-bindings anchorBlockHash ({}) differs from expected ({exp_ah})",
                parsed.anchor_block_hash
            ));
        }
    }
    for (key, entry) in &parsed.entries {
        if entry.claim_instance_key != *key {
            return Err(format!("claim binding entry key mismatch: {key}"));
        }
        if entry.program_id.is_empty()
            || entry.side_key.is_empty()
            || entry.action_group_key.is_empty()
        {
            return Err(format!(
                "claim binding missing required programId/sideKey/actionGroupKey: {key}"
            ));
        }
    }
    Ok(LoadedClaimBindingStore {
        doc: parsed,
        sha256: digest,
    })
}

/// Header line of `claim-touch-bindings.ndjson.gz` (`ClaimTouchBindingsHeader`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimTouchBindingsHeader {
    pub format: String,
    pub schema_version: u32,
    pub binding_semantics: String,
    pub engine_fingerprint: String,
    pub touched_digest_by_selector: BTreeMap<String, String>,
    pub chain_id: Option<u64>,
    pub anchor_block_hash: Option<String>,
    pub source_claims_sha256: String,
    pub source_claim_bindings_sha256: String,
    pub from_block: u64,
    pub to_block: u64,
    pub row_count: usize,
    pub bound_claim_count: usize,
    pub quarantined_claim_count: usize,
    pub total_extra_touches: usize,
    pub total_extra_resource_keys: usize,
}

/// One row of `claim-touch-bindings.ndjson.gz` (`ClaimTouchBindingRow`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaimTouchBindingRow {
    pub claim_instance_key: String,
    pub selector: String,
    pub target: Address,
    pub token_out: Address,
    pub action_group_key: String,
    pub touches: Vec<SqlExtraPoolTouch>,
    pub resource_keys: Vec<String>,
    pub quarantined: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawClaimTouchExtra {
    pool_address: String,
    #[serde(default)]
    pool_id: Option<String>,
    #[serde(default)]
    pool_namespace: Option<String>,
    #[serde(default)]
    activity: Option<RawClaimTouchActivity>,
}

#[derive(Deserialize)]
struct RawClaimTouchActivity {
    on: Vec<String>,
    #[serde(default)]
    assets: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawClaimTouchRow {
    v: u32,
    claim_instance_key: String,
    selector: String,
    target: String,
    token_out: String,
    action_group_key: String,
    #[serde(default)]
    touches: Vec<RawClaimTouchExtra>,
    #[serde(default)]
    resource_keys: Vec<String>,
    #[serde(default)]
    quarantined: bool,
}

/// Verification options for `load_verified_claim_touch_bindings`.
#[derive(Debug, Clone, Default)]
pub struct ClaimTouchBindingsVerifyOptions {
    pub expected_sha256: Option<String>,
    pub enforce_source_claims_sha256: Option<String>,
    pub enforce_source_claim_bindings_sha256: Option<String>,
    pub enforce_engine_fingerprint: Option<String>,
    pub enforce_chain_id: Option<u64>,
    pub enforce_anchor_block_hash: Option<String>,
    pub require_anchor_block_hash: bool,
}

/// Verified `claim-touch-bindings.ndjson.gz` table (`LoadedClaimTouchBindingsTable`).
#[derive(Debug, Clone)]
pub struct ClaimTouchBindingsTable {
    pub header: ClaimTouchBindingsHeader,
    pub sha256: String,
    pub rows_by_key: BTreeMap<String, ClaimTouchBindingRow>,
    pub quarantined_keys: BTreeSet<String>,
}

/// Fail-closed loader for `claim-touch-bindings.ndjson.gz`
/// (`loadVerifiedClaimTouchBindingsTableSync`).
pub fn load_verified_claim_touch_bindings(
    file_path: &Path,
    opts: &ClaimTouchBindingsVerifyOptions,
) -> Result<ClaimTouchBindingsTable, String> {
    let raw_bytes = fs::read(file_path).map_err(|e| {
        format!(
            "failed to read claim-touch-bindings '{}': {e}",
            file_path.display()
        )
    })?;
    let digest = sha256_hex(&raw_bytes);
    if let Some(exp) = &opts.expected_sha256 {
        if !is_hex_digest64(exp, true) || digest != exp.to_ascii_lowercase() {
            return Err(format!(
                "claim-touch-bindings digest mismatch for {}: expected={exp}, actual={digest}",
                file_path.display()
            ));
        }
    }
    let plain = gunzip_bounded(&raw_bytes, MAX_TOUCH_BINDINGS_UNZIPPED_BYTES)?;
    let text = std::str::from_utf8(&plain)
        .map_err(|e| format!("invalid UTF-8 in claim-touch-bindings: {e}"))?;
    let mut lines = text.lines().map(str::trim).filter(|l| !l.is_empty());
    let header_line = lines
        .next()
        .ok_or_else(|| format!("empty claim-touch-bindings file: {}", file_path.display()))?;
    let header: ClaimTouchBindingsHeader = serde_json::from_str(header_line)
        .map_err(|e| format!("invalid claim-touch-bindings header: {e}"))?;

    if header.format != CLAIM_TOUCH_BINDINGS_FORMAT {
        return Err(format!(
            "invalid claim-touch-bindings format: {}",
            header.format
        ));
    }
    if header.schema_version != TOUCH_BINDINGS_SCHEMA_VERSION {
        return Err(format!(
            "invalid claim-touch-bindings schemaVersion: {}",
            header.schema_version
        ));
    }
    if header.binding_semantics != TOUCH_BINDINGS_SEMANTICS {
        return Err("invalid claim-touch-bindings v2 bindingSemantics".into());
    }
    if !is_hex_digest64(&header.engine_fingerprint, true) {
        return Err("invalid claim-touch-bindings v2 engineFingerprint".into());
    }
    for (sel, dig) in &header.touched_digest_by_selector {
        if !is_hex_selector(sel, true) || !is_hex_digest64(dig, true) {
            return Err(format!(
                "malformed claim touchedDigestBySelector entry ({sel})"
            ));
        }
    }
    let expected_chain = opts.enforce_chain_id.unwrap_or(1);
    match header.chain_id {
        Some(cid) if cid == expected_chain => {}
        Some(cid) => {
            return Err(format!(
                "claim-touch-bindings chainId mismatch ({cid} != {expected_chain})"
            ));
        }
        None if opts.enforce_chain_id.is_some() => {
            return Err(format!(
                "claim-touch-bindings missing required chainId ({expected_chain})"
            ));
        }
        None => {}
    }
    if let Some(ah) = &header.anchor_block_hash {
        if !is_hex_word64(ah, true) {
            return Err("malformed claim-touch-bindings anchorBlockHash".into());
        }
    }
    if let Some(exp_ah) = &opts.enforce_anchor_block_hash {
        match &header.anchor_block_hash {
            Some(actual_ah) if !actual_ah.eq_ignore_ascii_case(exp_ah) => {
                return Err(format!(
                    "claim-touch-bindings anchorBlockHash mismatch ({actual_ah} != {exp_ah})"
                ));
            }
            None if opts.require_anchor_block_hash => {
                return Err("claim-touch-bindings missing required anchorBlockHash".into());
            }
            _ => {}
        }
    }
    if let Some(exp_claims) = &opts.enforce_source_claims_sha256 {
        if !header.source_claims_sha256.eq_ignore_ascii_case(exp_claims) {
            return Err("claim-touch-bindings sourceClaimsSha256 mismatch".into());
        }
    }
    if let Some(exp_cb) = &opts.enforce_source_claim_bindings_sha256 {
        if !header
            .source_claim_bindings_sha256
            .eq_ignore_ascii_case(exp_cb)
        {
            return Err("claim-touch-bindings sourceClaimBindingsSha256 mismatch".into());
        }
    }
    if let Some(exp_fp) = &opts.enforce_engine_fingerprint {
        if !header.engine_fingerprint.eq_ignore_ascii_case(exp_fp) {
            return Err("claim-touch-bindings engineFingerprint mismatch".into());
        }
    }

    let mut rows_by_key = BTreeMap::new();
    let mut quarantined_keys = BTreeSet::new();
    for line in lines {
        let raw: RawClaimTouchRow = serde_json::from_str(line)
            .map_err(|e| format!("invalid claim touch row JSON: {e}"))?;
        if raw.v != TOUCH_BINDINGS_SCHEMA_VERSION {
            return Err(format!(
                "legacy/unversioned claim touch row rejected (expected v={}, got {})",
                TOUCH_BINDINGS_SCHEMA_VERSION, raw.v
            ));
        }
        if raw.claim_instance_key.is_empty() {
            return Err("invalid claim touch row key".into());
        }
        let target = parse_eth_address(&raw.target)?;
        let token_out = parse_eth_address(&raw.token_out)?;
        let mut touches = Vec::with_capacity(raw.touches.len());
        for t in raw.touches {
            let pool_address = parse_eth_address(&t.pool_address)?;
            let activity = match t.activity {
                Some(a) => {
                    let mut on = Vec::with_capacity(a.on.len());
                    for k in &a.on {
                        on.push(ActivityKind::parse_str(k)?);
                    }
                    let mut assets = Vec::with_capacity(a.assets.len());
                    for tok in &a.assets {
                        assets.push(parse_eth_address(tok)?);
                    }
                    Some(PoolActivityRule { on, assets })
                }
                None => None,
            };
            touches.push(SqlExtraPoolTouch {
                pool_address,
                pool_id: t.pool_id,
                pool_namespace: t.pool_namespace,
                activity,
            });
        }
        if raw.quarantined {
            quarantined_keys.insert(raw.claim_instance_key.clone());
        }
        let key = raw.claim_instance_key.clone();
        let row = ClaimTouchBindingRow {
            claim_instance_key: raw.claim_instance_key,
            selector: raw.selector.to_ascii_lowercase(),
            target,
            token_out,
            action_group_key: raw.action_group_key,
            touches,
            resource_keys: raw.resource_keys,
            quarantined: raw.quarantined,
        };
        if rows_by_key.insert(key.clone(), row).is_some() {
            return Err(format!("duplicate claim touch row: {key}"));
        }
    }

    if rows_by_key.len() != header.row_count {
        return Err(format!(
            "claim-touch-bindings rowCount differs from header ({} != {})",
            rows_by_key.len(),
            header.row_count
        ));
    }

    Ok(ClaimTouchBindingsTable {
        header,
        sha256: digest,
        rows_by_key,
        quarantined_keys,
    })
}

/// Exact port of `isEvmPrecompileAddress` (`sql-oracle-touch-dependencies.ts:L38`):
/// returns `true` if `addr` is an EVM precompile (`0x0000...0001`..`0x0000...00ff`, excluding zero).
pub fn is_evm_precompile_address(addr: Address) -> bool {
    let bytes = addr.as_slice();
    bytes[..19].iter().all(|&b| b == 0) && bytes[19] >= 1
}

/// Formats an address as a 32-byte zero-padded lowercase hex pool ID (`padAssetPoolId`).
pub fn pad_asset_pool_id(asset: Address) -> Result<String, String> {
    if asset == Address::ZERO {
        return Err("invalid asset-scoped pool token address (zero)".into());
    }
    let hex_addr = format_addr_lower(asset);
    Ok(format!("0x000000000000000000000000{}", &hex_addr[2..]))
}
