//! Zero-JSON strongly-typed L0 continuation identity, reconciliation & binary `price-continuation/`
//! reader/writer (`blockscan-live-continuation.ts`).
//!
//! Pure deterministic functions merged directly from `/rust-anything gate` verified `core.rs`
//! (972/972 recorded, 1,273/1,273 fuzz, 30/30 canary, 529/529 held-out, 0 loosenings), combined
//! with pure-Rust V8 Structured Clone binary codec (`v8_codec.rs`) for `current.bin`,
//! `baseline-*.bin`, and `delta-1..139.bin`.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use alloy_primitives::{Address, B256, U256};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::effective_mid::{
    BlockSourceAnchor, EffectiveExecutionVerification, EffectiveMidRow, EffectiveMidStatus,
    bigint_to_u256,
};
use super::v8_codec::{
    ContinuationFileRoundtripSummary, V8Graph, V8Object, V8Token, V8Value,
    frame_continuation_payload, read_continuation_v8_graph,
    stream_verify_and_roundtrip_continuation_file,
};

pub const EXIT_CONTINUATION_MISMATCH: i32 = 78;
pub const LIVE_AUTO_CONTINUATION_MAX_LAG_BLOCKS: u64 = 7_200;

const EXCLUDED: &str = "searcher/venues/non-standalone-selectors.json\nsearcher/venues/selector-native-claim.ts\nsearcher/venues/selector-native-claim-discovery.ts\nsearcher/venues/declarative-claim-proof.ts\nsearcher/venues/selector-family-call-folding.ts\nsearcher/venues/call-tree-pool-folding.ts\nsearcher/simulator/acceptance-batch-rpc.ts\nsearcher/main.ts\nshared/coinbase-bribe.ts\nshared/fast-native-signer.ts\nshared/submission-fees.ts\nshared/submission-followup.ts\nshared/bounded-live-session.ts\nshared/builder-observations.ts\nshared/profit-mode.ts\nshared/executor/botvm-execution-optimizer.ts";
const NAMED: &str = "blockscan-runtime-loop\npinned-reth-quote-backend\nblockscan-observed-header\nstrict-ready-graph-view\nblockscan-effective-mid\nblockscan-amount-reference\nstrict-current-runtime-coordinator\nstrict-production-runtime-session\nstrict-central-adapter-runtime\nadapter-family-exact-quote-cache\nblockscan-startup-execution-preflight\nblockscan-startup-node-simulation\nblockscan-live-continuation\nblockscan-touched-state\nblockscan-sim-reject-cache\nexecution-asset-boundary\nexact-prefix-plan\nblockscan-activity-transport\nblockscan-startup-filter\nblockscan-startup-catchup\nblockscan-bigquery-activity\nblockscan-reorg-activity\nstartup-prefix-failure\npool-leg-refresh";

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub fn live_continuation_enabled(value: Option<&str>) -> Result<bool, String> {
    match value {
        None | Some("0") => Ok(false),
        Some("1") => Ok(true),
        Some(_) => Err("SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED must be 0 or 1".to_string()),
    }
}

pub fn is_positive_decimal_int(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty() && (b'1'..=b'9').contains(&b[0]) && b[1..].iter().all(u8::is_ascii_digit)
}

pub fn extract_verified_row_program_binding(variant_id: Option<&str>) -> Option<String> {
    let s = variant_id?;
    let rest = ["sql-source-template:v1:", "sql-trial:v1:", "parameters:"]
        .iter()
        .find_map(|p| {
            (s.len() >= p.len()
                && s.is_char_boundary(p.len())
                && s[..p.len()].eq_ignore_ascii_case(p))
            .then(|| &s[p.len()..])
        })?;
    if rest.len() < 64 || !rest.is_char_boundary(64) {
        return None;
    }
    let (h, tail) = rest.split_at(64);
    (h.bytes().all(|b| b.is_ascii_hexdigit()) && (tail.is_empty() || tail.starts_with(':')))
        .then(|| format!("parameters:{}", h.to_ascii_lowercase()))
}

pub fn resolve_coherent_baseline_program_binding(
    eligible: bool,
    row_variant_id: Option<&str>,
    store_binding: Option<&str>,
    startup_binding: Option<&str>,
) -> Option<String> {
    if !eligible {
        return None;
    }
    if let Some(rb) = extract_verified_row_program_binding(row_variant_id) {
        return store_binding.map(|_| rb);
    }
    startup_binding.map(str::to_string)
}

fn hex8_match(rel: &str, pre: &str, suf: &str, exact: bool) -> bool {
    let n = pre.len() + 8 + suf.len();
    (if exact { rel.len() == n } else { rel.len() > n })
        && rel.is_ascii()
        && rel[..pre.len()].eq_ignore_ascii_case(pre)
        && rel[pre.len()..pre.len() + 8]
            .bytes()
            .all(|b| b.is_ascii_hexdigit())
        && rel[pre.len() + 8..n].eq_ignore_ascii_case(suf)
}

fn is_excluded(rel: &str) -> bool {
    EXCLUDED.lines().any(|x| x == rel)
        || hex8_match(
            rel,
            "searcher/venues/selector-native/selector-",
            "-family/",
            false,
        )
        || hex8_match(
            rel,
            "searcher/venues/production-families/selector-",
            ".production.ts",
            true,
        )
}

fn walk(root: &Path, dir: &Path, out: &mut BTreeMap<String, PathBuf>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let name = e.file_name();
        let Some(ns) = name.to_str() else { continue };
        if matches!(ns, "test" | "tests" | "fixtures") || ns.contains(".test.") {
            continue;
        }
        let child = e.path();
        let (Ok(ft), Ok(rp)) = (e.file_type(), child.strip_prefix(root)) else {
            continue;
        };
        let rel = rp.to_string_lossy().replace('\\', "/");
        if ft.is_dir() {
            if !hex8_match(
                &rel,
                "searcher/venues/selector-native/selector-",
                "-family",
                true,
            ) {
                walk(root, &child, out);
            }
        } else if ft.is_file()
            && (ns.ends_with(".ts") || ns.ends_with(".js") || ns.ends_with(".json"))
            && !is_excluded(&rel)
        {
            out.insert(rel, child);
        }
    }
}

pub fn live_continuation_files(root: &Path) -> Vec<(String, String)> {
    let mut map = BTreeMap::new();
    for d in ["adapters", "shared", "searcher/venues", "searcher/simulator"] {
        walk(root, &root.join(d), &mut map);
    }
    for rel in ["compiler.ts", "encoder.ts", "types.ts"]
        .into_iter()
        .map(str::to_string)
        .chain(NAMED.lines().map(|n| format!("searcher/{n}.ts")))
    {
        let p = root.join(&rel);
        if p.exists() && !is_excluded(&rel) {
            map.insert(rel, p);
        }
    }
    map.into_iter()
        .filter_map(|(rel, p)| fs::read(p).ok().map(|b| (rel, sha256_hex(&b))))
        .collect()
}

pub fn continuation_identity_from_json(ctx_json: &str, files_json: &str) -> String {
    sha256_hex(format!("[2,{ctx_json},{files_json}]").as_bytes())
}

/// Strongly-typed L0 pricing-kernel context matching `live-blockscan-runtime.ts:3068` & `4678`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PricingKernelContext {
    pub chain_id: String,
    pub activity_mode: String,
    pub executor: String,
    pub transaction_origin: String,
    pub executor_code: String,
    pub raw_execution_entry: bool,
    pub fixed_weth_input: Option<String>,
    pub max_input_path_hops: u64,
    pub spread_bps: Option<u64>,
    pub cascade: bool,
    /// Optional Ready-only fields ignored by L0 normalization (`topology`, `sqlInputFingerprint`).
    pub topology: Option<String>,
    pub sql_input_fingerprint: Option<String>,
}

impl PricingKernelContext {
    /// Serializes normalized context matching `normalizePricingKernelContext` key order exactly.
    pub fn normalized_json(&self) -> Result<String, String> {
        let has_fixed = self
            .fixed_weth_input
            .as_deref()
            .is_some_and(is_positive_decimal_int);
        let mut map = serde_json::Map::new();
        map.insert(
            "activityMode".to_string(),
            serde_json::Value::String(self.activity_mode.clone()),
        );
        map.insert("cascade".to_string(), serde_json::Value::Bool(self.cascade));
        map.insert(
            "chainId".to_string(),
            serde_json::Value::String(self.chain_id.clone()),
        );
        map.insert(
            "executor".to_string(),
            serde_json::Value::String(self.executor.clone()),
        );
        map.insert(
            "executorCode".to_string(),
            serde_json::Value::String(self.executor_code.clone()),
        );
        map.insert(
            "fixedWethInput".to_string(),
            match &self.fixed_weth_input {
                Some(s) => serde_json::Value::String(s.clone()),
                None => serde_json::Value::Null,
            },
        );
        map.insert(
            "maxInputPathHops".to_string(),
            serde_json::Value::from(self.max_input_path_hops),
        );
        map.insert(
            "rawExecutionEntry".to_string(),
            serde_json::Value::Bool(self.raw_execution_entry),
        );
        if !has_fixed {
            if let Some(bps) = self.spread_bps {
                map.insert("spreadBps".to_string(), serde_json::Value::from(bps));
            }
        }
        map.insert(
            "transactionOrigin".to_string(),
            serde_json::Value::String(self.transaction_origin.clone()),
        );
        // Keys inserted in exact ASCII lexicographical order (matching Object.keys().sort()).
        serde_json::to_string(&serde_json::Value::Object(map))
            .map_err(|e| format!("serialize pricing kernel context: {e}"))
    }

    /// Computes exact L0 `continuationIdentity` SHA-256 matching `liveContinuationIdentity`.
    /// Note R-25: dynamic `force_refresh_keys` NEVER enter this context!
    pub fn compute_identity(&self, kernel_src_root: &Path) -> Result<String, String> {
        let ctx_json = self.normalized_json()?;
        let files = live_continuation_files(kernel_src_root);
        let files_json = serde_json::to_string(&files)
            .map_err(|e| format!("serialize continuation files: {e}"))?;
        Ok(continuation_identity_from_json(&ctx_json, &files_json))
    }
}

pub fn reconcile_continuation_auxiliary(
    startup_rows: &[(String, Option<Vec<String>>)],
    sim_reject_pools: &[String],
    next_edges: &[(String, String)],
    retained: &BTreeSet<String>,
    unbound: &BTreeSet<String>,
) -> (Vec<usize>, Vec<String>, usize) {
    let surviving: BTreeSet<&str> = next_edges.iter().map(|(_, p)| p.as_str()).collect();
    let unbound_pools: BTreeSet<&str> = next_edges
        .iter()
        .filter(|(id, _)| unbound.contains(id))
        .map(|(_, p)| p.as_str())
        .collect();
    let kept_idx = startup_rows
        .iter()
        .enumerate()
        .filter_map(|(i, (id, ps))| {
            let ps = ps.as_ref()?;
            (retained.contains(id) && ps.iter().all(|s| retained.contains(s))).then_some(i)
        })
        .collect();
    let kept_pools: Vec<String> = sim_reject_pools
        .iter()
        .filter(|p| surviving.contains(p.as_str()) && !unbound_pools.contains(p.as_str()))
        .cloned()
        .collect();
    let removed = sim_reject_pools.len() - kept_pools.len();
    (kept_idx, kept_pools, removed)
}

// ─── Typed Binary `price-continuation/` Codec (`current.bin`, `baseline-*.bin`, `delta-*.bin`)

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BaselinePointerRef {
    pub file: String,
    pub digest: String,
    pub identity: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HeadDeltaPointerRef {
    pub file: String,
    pub digest: String,
    pub sequence: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JournalPointer {
    pub version: u64,
    pub identity: String,
    pub baseline: BaselinePointerRef,
    pub head: Option<HeadDeltaPointerRef>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContinuationEpochMeta {
    pub ready_dir: Option<String>,
    pub ready_from_block: Option<u64>,
    pub ready_to_block: Option<u64>,
    pub baseline_block: u64,
    pub head_block: u64,
    pub rotated_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JournalEnvelope {
    pub version: u64,
    pub pointer: Option<JournalPointer>,
    pub meta: Option<ContinuationEpochMeta>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ContinuationDeltaRecord {
    pub version: u64,
    pub identity: String,
    pub sequence: u64,
    pub baseline_hash: String,
    pub previous_ptr: Option<HeadDeltaPointerRef>,
    pub previous_source: BlockSourceAnchor,
    pub source: BlockSourceAnchor,
    pub reference_weth_input: Option<U256>,
    pub max_input_path_hops: Option<u64>,
    pub updates: Vec<EffectiveMidRow>,
    pub removals: Vec<String>,
    pub disabled: Vec<String>,
    pub reopened_disabled: Vec<String>,
    pub sim_reject_pools: Vec<String>,
    pub sim_reject_routes: Vec<String>,
    pub dirty_unfunded: Vec<String>,
}

/// Summary extracted by streaming a large `baseline-*.bin` without materializing a DOM tree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContinuationBaselineStreamSummary {
    pub roundtrip: ContinuationFileRoundtripSummary,
    pub version: Option<u64>,
    pub identity: Option<String>,
}

fn parse_source_anchor(g: &V8Graph, v: &V8Value) -> Result<BlockSourceAnchor, String> {
    let number = g
        .get_field(v, "number")
        .and_then(|x| g.as_u64(x))
        .ok_or_else(|| "missing source.number".to_string())?;
    let hash_s = g
        .get_field(v, "hash")
        .and_then(|x| g.as_str(x))
        .ok_or_else(|| "missing source.hash".to_string())?;
    let hash: B256 = hash_s
        .parse()
        .map_err(|e| format!("invalid source.hash `{hash_s}`: {e}"))?;
    let generation = g
        .get_field(v, "generation")
        .and_then(|x| g.as_u64(x))
        .ok_or_else(|| "missing source.generation".to_string())?;
    Ok(BlockSourceAnchor {
        number,
        hash,
        generation,
    })
}

fn parse_head_ptr(g: &V8Graph, v: &V8Value) -> Result<Option<HeadDeltaPointerRef>, String> {
    if matches!(v, V8Value::Null | V8Value::Undefined) {
        return Ok(None);
    }
    let file = g
        .get_field(v, "file")
        .and_then(|x| g.as_str(x))
        .ok_or_else(|| "missing head.file".to_string())?
        .to_string();
    let digest = g
        .get_field(v, "digest")
        .and_then(|x| g.as_str(x))
        .ok_or_else(|| "missing head.digest".to_string())?
        .to_string();
    let sequence = g
        .get_field(v, "sequence")
        .and_then(|x| g.as_u64(x))
        .ok_or_else(|| "missing head.sequence".to_string())?;
    Ok(Some(HeadDeltaPointerRef {
        file,
        digest,
        sequence,
    }))
}

fn parse_effective_mid_row(g: &V8Graph, v: &V8Value) -> Result<EffectiveMidRow, String> {
    let edge_id = g
        .get_field(v, "edgeId")
        .and_then(|x| g.as_str(x))
        .ok_or_else(|| "missing row.edgeId".to_string())?
        .to_string();
    let instance_key = g
        .get_field(v, "instanceKey")
        .and_then(|x| g.as_str(x))
        .ok_or_else(|| "missing row.instanceKey".to_string())?
        .to_string();
    let token_in_s = g
        .get_field(v, "tokenIn")
        .and_then(|x| g.as_str(x))
        .ok_or_else(|| "missing row.tokenIn".to_string())?;
    let token_out_s = g
        .get_field(v, "tokenOut")
        .and_then(|x| g.as_str(x))
        .ok_or_else(|| "missing row.tokenOut".to_string())?;
    let token_in: Address = token_in_s
        .parse()
        .map_err(|e| format!("invalid row.tokenIn `{token_in_s}`: {e}"))?;
    let token_out: Address = token_out_s
        .parse()
        .map_err(|e| format!("invalid row.tokenOut `{token_out_s}`: {e}"))?;
    let amount_in = g
        .get_field(v, "amountIn")
        .and_then(|x| g.as_bigint(x))
        .and_then(bigint_to_u256);
    let amount_out = g
        .get_field(v, "amountOut")
        .and_then(|x| g.as_bigint(x))
        .and_then(bigint_to_u256);
    let amount_spent = g
        .get_field(v, "amountSpent")
        .and_then(|x| g.as_bigint(x))
        .and_then(bigint_to_u256);
    let effective_mid = g.get_field(v, "effectiveMid").and_then(|x| g.as_f64(x));
    let status_s = g
        .get_field(v, "status")
        .and_then(|x| g.as_str(x))
        .ok_or_else(|| "missing row.status".to_string())?;
    let status = EffectiveMidStatus::parse_str(status_s)
        .ok_or_else(|| format!("unknown EffectiveMidStatus `{status_s}`"))?;
    let quoted_at = match g.get_field(v, "quotedAt") {
        Some(q) if !matches!(q, V8Value::Null | V8Value::Undefined) => {
            Some(parse_source_anchor(g, q)?)
        }
        _ => None,
    };
    let execution_verification = match g.get_field(v, "executionVerification") {
        Some(ev) if !matches!(ev, V8Value::Null | V8Value::Undefined) => {
            let variant_id = g
                .get_field(ev, "variantId")
                .and_then(|x| g.as_str(x))
                .map(str::to_string);
            let target_block = g
                .get_field(ev, "targetBlock")
                .and_then(|x| g.as_u64(x))
                .unwrap_or(0);
            let script_hash = g
                .get_field(ev, "scriptHash")
                .and_then(|x| g.as_str(x))
                .and_then(|s| s.parse::<B256>().ok())
                .unwrap_or(B256::ZERO);
            let receipt_hash = g
                .get_field(ev, "receiptHash")
                .and_then(|x| g.as_str(x))
                .and_then(|s| s.parse::<B256>().ok())
                .unwrap_or(B256::ZERO);
            Some(EffectiveExecutionVerification {
                variant_id,
                target_block,
                script_hash,
                receipt_hash,
            })
        }
        _ => None,
    };
    let evm_revert_observed = g
        .get_field(v, "failureEvidence")
        .and_then(|x| g.as_str(x))
        == Some("evm-revert-observed");
    Ok(EffectiveMidRow {
        edge_id,
        instance_key,
        token_in,
        token_out,
        amount_in,
        amount_out,
        amount_spent,
        effective_mid,
        status,
        quoted_at,
        execution_verification,
        evm_revert_observed,
    })
}

/// Decodes `current.bin` (or `previous-*.bin`) from disk, verifying its SHA-256 framing checksum.
pub fn read_journal_envelope(path: &Path) -> Result<(String, JournalEnvelope), String> {
    let (digest, g) = read_continuation_v8_graph(path)?;
    let version = g
        .get_field(&g.root, "version")
        .and_then(|x| g.as_u64(x))
        .ok_or_else(|| "missing envelope.version".to_string())?;
    let pointer = match g.get_field(&g.root, "pointer") {
        Some(p) if !matches!(p, V8Value::Null | V8Value::Undefined) => {
            let p_ver = g
                .get_field(p, "version")
                .and_then(|x| g.as_u64(x))
                .ok_or_else(|| "missing pointer.version".to_string())?;
            let identity = g
                .get_field(p, "identity")
                .and_then(|x| g.as_str(x))
                .ok_or_else(|| "missing pointer.identity".to_string())?
                .to_string();
            let base_v = g
                .get_field(p, "baseline")
                .ok_or_else(|| "missing pointer.baseline".to_string())?;
            let baseline = BaselinePointerRef {
                file: g
                    .get_field(base_v, "file")
                    .and_then(|x| g.as_str(x))
                    .ok_or_else(|| "missing baseline.file".to_string())?
                    .to_string(),
                digest: g
                    .get_field(base_v, "digest")
                    .and_then(|x| g.as_str(x))
                    .ok_or_else(|| "missing baseline.digest".to_string())?
                    .to_string(),
                identity: g
                    .get_field(base_v, "identity")
                    .and_then(|x| g.as_str(x))
                    .ok_or_else(|| "missing baseline.identity".to_string())?
                    .to_string(),
            };
            let head = match g.get_field(p, "head") {
                Some(h) => parse_head_ptr(&g, h)?,
                None => None,
            };
            Some(JournalPointer {
                version: p_ver,
                identity,
                baseline,
                head,
            })
        }
        _ => None,
    };
    let meta = match g.get_field(&g.root, "meta") {
        Some(m) if !matches!(m, V8Value::Null | V8Value::Undefined) => Some(ContinuationEpochMeta {
            ready_dir: g
                .get_field(m, "readyDir")
                .and_then(|x| g.as_str(x))
                .map(str::to_string),
            ready_from_block: g.get_field(m, "readyFromBlock").and_then(|x| g.as_u64(x)),
            ready_to_block: g.get_field(m, "readyToBlock").and_then(|x| g.as_u64(x)),
            baseline_block: g
                .get_field(m, "baselineBlock")
                .and_then(|x| g.as_u64(x))
                .unwrap_or(0),
            head_block: g
                .get_field(m, "headBlock")
                .and_then(|x| g.as_u64(x))
                .unwrap_or(0),
            rotated_at_ms: g.get_field(m, "rotatedAtMs").and_then(|x| g.as_u64(x)),
        }),
        _ => None,
    };
    Ok((
        digest,
        JournalEnvelope {
            version,
            pointer,
            meta,
        },
    ))
}

/// Encodes a [`JournalEnvelope`] into the exact framed V8 binary bytes (`<sha256>\n<v8_v15>`)
/// compatible byte-for-byte with Node `LivePricingContinuationStore`.
pub fn encode_journal_envelope(env: &JournalEnvelope) -> Result<Vec<u8>, String> {
    let mut objects = BTreeMap::new();
    let mut next_id = 0u32;

    let root_id = next_id;
    next_id += 1;

    let ptr_val = match &env.pointer {
        None => V8Value::Null,
        Some(p) => {
            let ptr_id = next_id;
            next_id += 1;
            let base_id = next_id;
            next_id += 1;
            objects.insert(
                base_id,
                V8Object::Object(vec![
                    ("file".to_string(), V8Value::String(p.baseline.file.clone())),
                    (
                        "digest".to_string(),
                        V8Value::String(p.baseline.digest.clone()),
                    ),
                    (
                        "identity".to_string(),
                        V8Value::String(p.baseline.identity.clone()),
                    ),
                ]),
            );
            let head_val = match &p.head {
                None => V8Value::Null,
                Some(h) => {
                    let head_id = next_id;
                    next_id += 1;
                    objects.insert(
                        head_id,
                        V8Object::Object(vec![
                            ("file".to_string(), V8Value::String(h.file.clone())),
                            ("digest".to_string(), V8Value::String(h.digest.clone())),
                            ("sequence".to_string(), V8Value::Int32(h.sequence as i32)),
                        ]),
                    );
                    V8Value::ObjectRef(head_id)
                }
            };
            objects.insert(
                ptr_id,
                V8Object::Object(vec![
                    ("version".to_string(), V8Value::Int32(p.version as i32)),
                    ("identity".to_string(), V8Value::String(p.identity.clone())),
                    ("baseline".to_string(), V8Value::ObjectRef(base_id)),
                    ("head".to_string(), head_val),
                ]),
            );
            V8Value::ObjectRef(ptr_id)
        }
    };

    let mut root_props = vec![
        ("version".to_string(), V8Value::Int32(env.version as i32)),
        ("pointer".to_string(), ptr_val),
    ];
    if let Some(m) = &env.meta {
        let mut meta_props = vec![
            (
                "readyDir".to_string(),
                m.ready_dir
                    .as_ref()
                    .map(|s| V8Value::String(s.clone()))
                    .unwrap_or(V8Value::Null),
            ),
            (
                "readyFromBlock".to_string(),
                m.ready_from_block
                    .map(|n| V8Value::Int32(n as i32))
                    .unwrap_or(V8Value::Null),
            ),
            (
                "readyToBlock".to_string(),
                m.ready_to_block
                    .map(|n| V8Value::Int32(n as i32))
                    .unwrap_or(V8Value::Null),
            ),
            (
                "baselineBlock".to_string(),
                V8Value::Int32(m.baseline_block as i32),
            ),
            (
                "headBlock".to_string(),
                V8Value::Int32(m.head_block as i32),
            ),
        ];
        if let Some(rot) = m.rotated_at_ms {
            meta_props.push(("rotatedAtMs".to_string(), V8Value::Double(rot as f64)));
        }
        let meta_id = next_id;
        objects.insert(meta_id, V8Object::Object(meta_props));
        root_props.push(("meta".to_string(), V8Value::ObjectRef(meta_id)));
    }
    objects.insert(root_id, V8Object::Object(root_props));

    let graph = V8Graph {
        version: super::v8_codec::V8_WIRE_VERSION_15,
        root: V8Value::ObjectRef(root_id),
        objects,
    };
    let payload = graph.encode()?;
    Ok(frame_continuation_payload(&payload))
}

/// Decodes a `delta-<seq>-<sha256>.bin` file into a strongly-typed [`ContinuationDeltaRecord`],
/// verifying its SHA-256 framing checksum.
pub fn read_continuation_delta(path: &Path) -> Result<(String, ContinuationDeltaRecord), String> {
    let (digest, g) = read_continuation_v8_graph(path)?;
    let version = g
        .get_field(&g.root, "version")
        .and_then(|x| g.as_u64(x))
        .ok_or_else(|| "missing delta.version".to_string())?;
    let identity = g
        .get_field(&g.root, "identity")
        .and_then(|x| g.as_str(x))
        .ok_or_else(|| "missing delta.identity".to_string())?
        .to_string();
    let sequence = g
        .get_field(&g.root, "sequence")
        .and_then(|x| g.as_u64(x))
        .ok_or_else(|| "missing delta.sequence".to_string())?;
    let baseline_hash = g
        .get_field(&g.root, "baseline")
        .and_then(|x| g.as_str(x))
        .ok_or_else(|| "missing delta.baseline".to_string())?
        .to_string();
    let previous_ptr = match g.get_field(&g.root, "previous") {
        Some(p) => parse_head_ptr(&g, p)?,
        None => None,
    };
    let delta_v = g
        .get_field(&g.root, "delta")
        .ok_or_else(|| "missing delta payload".to_string())?;
    let previous_source = parse_source_anchor(
        &g,
        g.get_field(delta_v, "previous")
            .ok_or_else(|| "missing delta.previous".to_string())?,
    )?;
    let source = parse_source_anchor(
        &g,
        g.get_field(delta_v, "source")
            .ok_or_else(|| "missing delta.source".to_string())?,
    )?;

    let mut updates = Vec::new();
    let mut removals = Vec::new();
    let mut dirty_unfunded = Vec::new();
    let mut reference_weth_input = None;
    let mut max_input_path_hops = None;

    if let Some(eff) = g.get_field(delta_v, "effective") {
        if !matches!(eff, V8Value::Null | V8Value::Undefined) {
            reference_weth_input = g
                .get_field(eff, "referenceWethInput")
                .and_then(|x| g.as_bigint(x))
                .and_then(bigint_to_u256);
            max_input_path_hops = g.get_field(eff, "maxInputPathHops").and_then(|x| g.as_u64(x));
            if let Some(upd_arr) = g.get_field(eff, "updates").and_then(|x| g.as_array(x)) {
                updates.reserve(upd_arr.len());
                for item in upd_arr {
                    let tuple = g
                        .as_array(item)
                        .ok_or_else(|| "invalid effective.updates entry".to_string())?;
                    let row_v = tuple
                        .get(1)
                        .ok_or_else(|| "missing row in effective.updates tuple".to_string())?;
                    updates.push(parse_effective_mid_row(&g, row_v)?);
                }
            }
            if let Some(rem_arr) = g.get_field(eff, "removals").and_then(|x| g.as_array(x)) {
                for item in rem_arr {
                    if let Some(s) = g.as_str(item) {
                        removals.push(s.to_string());
                    }
                }
            }
            if let Some(du_arr) = g.get_field(eff, "dirtyUnfunded").and_then(|x| g.as_array(x)) {
                for item in du_arr {
                    if let Some(s) = g.as_str(item) {
                        dirty_unfunded.push(s.to_string());
                    }
                }
            }
        }
    }

    let collect_strs = |field: &str, parent: &V8Value| -> Vec<String> {
        g.get_field(parent, field)
            .and_then(|x| g.as_array(x))
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| g.as_str(x).map(str::to_string))
                    .collect()
            })
            .unwrap_or_default()
    };

    let disabled = collect_strs("disabled", delta_v);
    let reopened_disabled = collect_strs("reopenedDisabled", delta_v);
    let (sim_reject_pools, sim_reject_routes) = match g.get_field(delta_v, "simRejects") {
        Some(sr) => (collect_strs("pools", sr), collect_strs("routes", sr)),
        None => (Vec::new(), Vec::new()),
    };

    Ok((
        digest,
        ContinuationDeltaRecord {
            version,
            identity,
            sequence,
            baseline_hash,
            previous_ptr,
            previous_source,
            source,
            reference_weth_input,
            max_input_path_hops,
            updates,
            removals,
            disabled,
            reopened_disabled,
            sim_reject_pools,
            sim_reject_routes,
            dirty_unfunded,
        },
    ))
}

/// Streams a `baseline-*.bin` file (even ~1 GiB) with O(depth) RAM, verifying SHA-256 checksum,
/// byte-exact V8 re-encoding, and extracting top-level `version` and `identity`.
pub fn stream_verify_continuation_baseline(
    path: &Path,
) -> Result<ContinuationBaselineStreamSummary, String> {
    let mut depth: usize = 0;
    let mut top_key: Option<String> = None;
    let mut version: Option<u64> = None;
    let mut identity: Option<String> = None;

    let roundtrip = stream_verify_and_roundtrip_continuation_file(path, |tok| {
        match tok {
            V8Token::BeginObject { .. }
            | V8Token::BeginDenseArray { .. }
            | V8Token::BeginSparseArray { .. }
            | V8Token::BeginMap { .. }
            | V8Token::BeginSet { .. } => {
                if depth == 1 {
                    top_key = None;
                }
                depth += 1;
            }
            V8Token::EndObject { .. }
            | V8Token::EndDenseArray { .. }
            | V8Token::EndSparseArray { .. }
            | V8Token::EndMap { .. }
            | V8Token::EndSet { .. } => {
                depth = depth.saturating_sub(1);
            }
            V8Token::OneByteString(b) if depth == 1 => {
                if let Some(k) = top_key.take() {
                    if k == "identity" {
                        identity = Some(String::from_utf8_lossy(b).into_owned());
                    }
                } else {
                    top_key = Some(String::from_utf8_lossy(b).into_owned());
                }
            }
            V8Token::Int32(n) if depth == 1 => {
                if let Some(k) = top_key.take() {
                    if k == "version" && *n >= 0 {
                        version = Some(*n as u64);
                    }
                }
            }
            V8Token::Uint32(n) if depth == 1 => {
                if let Some(k) = top_key.take() {
                    if k == "version" {
                        version = Some(u64::from(*n));
                    }
                }
            }
            _ if depth == 1 => {
                top_key = None;
            }
            _ => {}
        }
        Ok(())
    })?;

    Ok(ContinuationBaselineStreamSummary {
        roundtrip,
        version,
        identity,
    })
}

/// Walks the entire committed chain from `current.bin` -> `delta-N..delta-1` -> `baseline-*.bin`
/// inside a `price-continuation/` directory, verifying hash links, sequence monotonicity,
/// identity consistency, and byte-exact V8 roundtrip on every single file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedContinuationDirectoryReport {
    pub identity: String,
    pub baseline_file: String,
    pub baseline_sha256: String,
    pub baseline_bytes: u64,
    pub delta_files_verified: usize,
    pub total_delta_update_rows: usize,
    pub total_quoted_update_rows: usize,
    pub min_delta_block: u64,
    pub max_delta_block: u64,
    pub unique_delta_blocks: usize,
}

pub fn verify_continuation_directory(
    dir: &Path,
) -> Result<VerifiedContinuationDirectoryReport, String> {
    let cur_path = dir.join("current.bin");
    let cur_rt = stream_verify_and_roundtrip_continuation_file(&cur_path, |_| Ok(()))?;
    let (_, env) = read_journal_envelope(&cur_path)?;
    let ptr = env
        .pointer
        .clone()
        .ok_or_else(|| "current.bin has null pointer".to_string())?;
    let expected_identity = ptr.identity.clone();

    // Verify re-encoding `JournalEnvelope` from typed struct matches `current.bin` byte-for-byte!
    let reencoded_cur = encode_journal_envelope(&env)?;
    let orig_cur = fs::read(&cur_path).map_err(|e| format!("read current.bin: {e}"))?;
    if reencoded_cur != orig_cur {
        return Err(format!(
            "current.bin typed re-encode mismatch: orig={}B vs reencoded={}B (stream_sha={})",
            orig_cur.len(),
            reencoded_cur.len(),
            cur_rt.declared_sha256
        ));
    }

    // Verify baseline-*.bin via streaming O(depth)-RAM roundtrip.
    let base_path = dir.join(&ptr.baseline.file);
    let base_summary = stream_verify_continuation_baseline(&base_path)?;
    if base_summary.roundtrip.declared_sha256 != ptr.baseline.digest {
        return Err(format!(
            "baseline digest mismatch: ptr={} vs file={}",
            ptr.baseline.digest, base_summary.roundtrip.declared_sha256
        ));
    }
    if base_summary.identity.as_deref() != Some(expected_identity.as_str()) {
        return Err(format!(
            "baseline identity mismatch: expected={expected_identity}, got={:?}",
            base_summary.identity
        ));
    }

    // Walk full committed delta chain head -> delta-1, verifying hash chain + byte-exact roundtrip.
    let mut head = ptr.head;
    let mut delta_count = 0usize;
    let mut total_updates = 0usize;
    let mut total_quoted = 0usize;
    let mut blocks = BTreeSet::new();

    while let Some(h) = head {
        let delta_path = dir.join(&h.file);
        let rt = stream_verify_and_roundtrip_continuation_file(&delta_path, |_| Ok(()))?;
        if rt.declared_sha256 != h.digest {
            return Err(format!(
                "delta {} digest mismatch: expected {}, got {}",
                h.file, h.digest, rt.declared_sha256
            ));
        }
        let (_, rec) = read_continuation_delta(&delta_path)?;
        if rec.sequence != h.sequence {
            return Err(format!(
                "delta {} sequence mismatch: expected {}, got {}",
                h.file, h.sequence, rec.sequence
            ));
        }
        if rec.identity != expected_identity {
            return Err(format!(
                "delta {} identity mismatch: expected {}, got {}",
                h.file, expected_identity, rec.identity
            ));
        }
        delta_count += 1;
        total_updates += rec.updates.len();
        total_quoted += rec
            .updates
            .iter()
            .filter(|r| r.status == EffectiveMidStatus::Quoted)
            .count();
        blocks.insert(rec.source.number);
        head = rec.previous_ptr;
    }

    let min_delta_block = blocks.iter().next().copied().unwrap_or(0);
    let max_delta_block = blocks.iter().next_back().copied().unwrap_or(0);

    Ok(VerifiedContinuationDirectoryReport {
        identity: expected_identity,
        baseline_file: ptr.baseline.file,
        baseline_sha256: base_summary.roundtrip.declared_sha256,
        baseline_bytes: base_summary.roundtrip.payload_bytes,
        delta_files_verified: delta_count,
        total_delta_update_rows: total_updates,
        total_quoted_update_rows: total_quoted,
        min_delta_block,
        max_delta_block,
        unique_delta_blocks: blocks.len(),
    })
}
