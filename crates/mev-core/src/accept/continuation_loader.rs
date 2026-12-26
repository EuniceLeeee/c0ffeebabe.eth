//! Full streaming `price-continuation/` quoted-edge loader (`#![forbid(unsafe_code)]`).
//!
//! Directly decodes `current.bin` -> `baseline-*.bin` (~918 MiB) -> `delta-1..N.bin`
//! via `mev_core::pricing::v8_codec::stream_parse_v8` and `read_continuation_delta`,
//! permanently fixing the legacy TS `--seed-continuation-dir` bug that only loaded 28 edges.
//!
//! Streaming `baseline-*.bin` keeps peak RAM bounded (~O(effectiveMids.rows)) instead of
//! materializing the full ~918 MiB V8 DOM, while verifying exact SHA-256 checksums on every file
//! and tracking `poolOrigins` across all deltas (yielding all 95,700+ quoted edges on Stage 0).

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::File;
use std::io::{self, BufReader, Read};
use std::path::Path;

use alloy_primitives::{B256, U256};
use num_bigint::BigInt;
use sha2::{Digest, Sha256};

use crate::pricing::continuation::{
    extract_verified_row_program_binding, read_continuation_delta, read_journal_envelope,
};
use crate::pricing::effective_mid::{
    BlockSourceAnchor, EffectiveMidStatus, bigint_to_u256, canonical_mainnet_weth,
    normalize_effective_entry_tokens,
};
use crate::pricing::v8_codec::{
    V8Token, one_byte_to_string, stream_parse_v8, two_byte_to_string, v8_bigint_to_num,
};
use crate::ready::canonical::format_addr_lower;
use crate::ready::SqlPriceEdge;

pub const DEFAULT_REFERENCE_WETH_INPUT_WEI: u128 = 20_000_000_000_000_000;
pub const DEFAULT_MAX_INPUT_PATH_HOPS: u64 = 4;

/// Compact per-edge quoted row extracted from `price-continuation/`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuotedEdgeInfo {
    pub edge_id: String,
    pub selector: String,
    pub token_in: String,
    pub token_out: String,
    pub pool_key: String,
    pub amount_in: U256,
    pub amount_out: U256,
    pub amount_spent: Option<U256>,
    pub variant_id: Option<String>,
    pub program_key: Option<String>,
}

/// Startup probe observation extracted from `baseline.startup.rows` (used for `<99%` fill guard).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StartupObservationInfo {
    pub status: String,
    pub amount_in: Option<U256>,
    pub amount_out: Option<U256>,
    pub amount_spent: Option<U256>,
    pub failure_stage: Option<String>,
}

/// Raw row tracked while replaying `baseline-*.bin` + `delta-1..N.bin`.
#[derive(Debug, Clone, Default)]
struct RawContinuationRow {
    edge_id: String,
    instance_key: String,
    status: String,
    token_in: String,
    token_out: String,
    amount_in: Option<U256>,
    amount_out: Option<U256>,
    amount_spent: Option<U256>,
    variant_id: Option<String>,
}

/// Complete offline continuation snapshot decoded from `price-continuation/`.
#[derive(Debug, Clone)]
pub struct OfflineContinuationSnapshot {
    pub identity: String,
    pub source: BlockSourceAnchor,
    pub baseline_file: String,
    pub baseline_block: u64,
    pub delta_count: usize,
    pub max_input_path_hops: u64,
    pub reference_weth_input: U256,
    pub entry_tokens: BTreeSet<String>,
    /// All active quoted edges (direct `status == "quoted"` plus `missing-valuation` backed by a
    /// live `poolOrigins` entry, matching `quoted-edge-funnel-gate.ts::loadContinuationSnapshotOffline`).
    pub quoted_rows: BTreeMap<String, QuotedEdgeInfo>,
    /// Latest continuation status for every edge present in the continuation snapshot.
    pub row_status_by_edge_id: HashMap<String, String>,
    /// Total rows present in the continuation snapshot per lowercase selector (used to detect
    /// selectors intentionally excluded from a partial live dry-run via `activation.json`).
    pub continuation_rows_by_selector: BTreeMap<String, usize>,
    pub disabled_edge_ids: HashSet<String>,
    pub sim_reject_pools: HashSet<String>,
    pub startup_observations: HashMap<String, StartupObservationInfo>,
    /// Latest block-level delta quotes retained for in-window Rule 3 witness verification
    /// (`(block_number, edge_id) -> (amount_in, amount_out)`).
    pub recent_delta_quotes: Vec<(u64, String, U256, U256)>,
}

/// Canonical pool key matching `quoted-edge-funnel-gate.ts::edgePoolKey`.
pub fn edge_pool_key(edge: &SqlPriceEdge) -> String {
    format!(
        "{}|{}|{}",
        format_addr_lower(edge.pool_address),
        edge.pool_namespace
            .as_deref()
            .unwrap_or("")
            .to_ascii_lowercase(),
        edge.pool_id.as_deref().unwrap_or("").to_ascii_lowercase(),
    )
}

struct HashingReader<R> {
    inner: R,
    hasher: Sha256,
}

impl<R: Read> Read for HashingReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        if n > 0 {
            self.hasher.update(&buf[..n]);
        }
        Ok(n)
    }
}

#[derive(Debug, Clone)]
enum StreamFrame {
    Object {
        expecting_key: bool,
        current_key: Option<String>,
    },
    DenseArray {
        length: u32,
        next_index: u32,
        expecting_extra_key: bool,
        current_extra_key: Option<String>,
    },
    SparseArray {
        expecting_key: bool,
    },
    Map {
        expecting_key: bool,
        current_key: Option<String>,
    },
    Set,
}

impl StreamFrame {
    fn on_value_slot_consumed(&mut self) {
        match self {
            StreamFrame::Object {
                expecting_key,
                current_key,
            } => {
                *expecting_key = true;
                *current_key = None;
            }
            StreamFrame::DenseArray {
                length,
                next_index,
                expecting_extra_key,
                current_extra_key,
            } => {
                if *next_index < *length {
                    *next_index += 1;
                } else {
                    *expecting_extra_key = true;
                    *current_extra_key = None;
                }
            }
            StreamFrame::SparseArray { expecting_key } => {
                *expecting_key = !*expecting_key;
            }
            StreamFrame::Map {
                expecting_key,
                current_key,
            } => {
                *expecting_key = true;
                *current_key = None;
            }
            StreamFrame::Set => {}
        }
    }

    fn current_field_name(&self) -> Option<&str> {
        match self {
            StreamFrame::Object {
                expecting_key: false,
                current_key,
            } => current_key.as_deref(),
            StreamFrame::DenseArray {
                expecting_extra_key: false,
                current_extra_key,
                ..
            } => current_extra_key.as_deref(),
            _ => None,
        }
    }
}

fn parse_u256_decimal(s: &str) -> Option<U256> {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return None;
    }
    U256::from_str_radix(trimmed, 10).ok()
}

fn parse_bigint_u256(sign_negative: bool, le_bytes: &[u8]) -> Option<U256> {
    if sign_negative {
        return None;
    }
    let bi: BigInt = v8_bigint_to_num(false, le_bytes);
    bigint_to_u256(&bi)
}

fn parse_disabled_instance_edge_id(raw: &str) -> String {
    if raw.starts_with('[') {
        if let Ok(serde_json::Value::Array(arr)) = serde_json::from_str::<serde_json::Value>(raw) {
            if let Some(edge_id) = arr.get(1).and_then(|v| v.as_str()) {
                return edge_id.to_string();
            }
        }
    }
    raw.to_string()
}

/// Extracted baseline data streamed from `baseline-*.bin` without full DOM materialization.
struct StreamedBaselineData {
    identity: Option<String>,
    source: BlockSourceAnchor,
    max_input_path_hops: u64,
    reference_weth_input: U256,
    entry_tokens: Vec<String>,
    rows: HashMap<String, RawContinuationRow>,
    disabled_instances: Vec<String>,
    sim_reject_pools: Vec<String>,
    startup_observations: HashMap<String, StartupObservationInfo>,
}

fn path_matches(path: &[Option<String>], expected: &[&str]) -> bool {
    if path.len() != expected.len() {
        return false;
    }
    path.iter()
        .zip(expected.iter())
        .all(|(p, e)| p.as_deref() == Some(*e))
}

fn path_starts_with(path: &[Option<String>], prefix: &[&str]) -> bool {
    if path.len() < prefix.len() {
        return false;
    }
    path.iter()
        .zip(prefix.iter())
        .all(|(p, e)| p.as_deref() == Some(*e))
}

/// Streams a checksummed `baseline-*.bin` file (`<64-hex-sha256>\n<v8_payload>`), verifying its
/// exact SHA-256 digest while extracting `effectiveMids`, `disabledInstances`, `simRejects.pools`,
/// and `startup.rows` in a single pass with bounded RAM.
fn stream_extract_baseline(
    path: &Path,
    expected_sha256: Option<&str>,
) -> Result<StreamedBaselineData, String> {
    let mut file = File::open(path).map_err(|e| format!("open baseline {}: {e}", path.display()))?;
    let mut header = [0u8; 65];
    file.read_exact(&mut header)
        .map_err(|e| format!("read baseline header {}: {e}", path.display()))?;
    if header[64] != b'\n' {
        return Err(format!(
            "invalid baseline checksum header newline in {}",
            path.display()
        ));
    }
    let declared_sha = std::str::from_utf8(&header[..64])
        .map_err(|_| format!("non-utf8 baseline sha256 header in {}", path.display()))?
        .to_string();
    if let Some(exp) = expected_sha256 {
        if declared_sha != exp {
            return Err(format!(
                "baseline digest mismatch in {}: expected {exp}, header has {declared_sha}",
                path.display()
            ));
        }
    }

    // Wrap `HashingReader` INSIDE `BufReader` so SHA-256 hashes 512 KiB chunks rather than
    // single bytes during streaming V8 token parsing.
    let mut buffered_hashing_reader = BufReader::with_capacity(
        512 * 1024,
        HashingReader {
            inner: file,
            hasher: Sha256::new(),
        },
    );

    let mut stack: Vec<StreamFrame> = Vec::with_capacity(32);
    let mut key_path: Vec<Option<String>> = Vec::with_capacity(32);

    let mut identity: Option<String> = None;
    let mut source_number: u64 = 0;
    let mut source_hash = String::new();
    let mut source_generation: u64 = 1;
    let mut max_input_path_hops: u64 = DEFAULT_MAX_INPUT_PATH_HOPS;
    let mut reference_weth_input: U256 = U256::from(DEFAULT_REFERENCE_WETH_INPUT_WEI);
    let mut entry_tokens: Vec<String> = Vec::new();
    let mut rows: HashMap<String, RawContinuationRow> = HashMap::with_capacity(190_000);
    let mut disabled_instances: Vec<String> = Vec::with_capacity(16_384);
    let mut sim_reject_pools: Vec<String> = Vec::with_capacity(16_384);
    let mut startup_observations: HashMap<String, StartupObservationInfo> =
        HashMap::with_capacity(100_000);

    // Active row state when streaming inside `pricing.pricing.effectiveMids.rows` (depth == 5).
    let mut in_eff_rows_map = false;
    let mut eff_rows_depth: usize = 0;
    let mut active_map_key: Option<String> = None;
    let mut active_row: Option<RawContinuationRow> = None;

    // Active startup pair state when streaming inside `startup.rows` (array of `[edgeId, { observation }]`).
    let mut in_startup_rows = false;
    let mut startup_rows_depth: usize = 0;
    let mut active_startup_edge_id: Option<String> = None;
    let mut active_startup_obs: Option<StartupObservationInfo> = None;
    let mut in_startup_obs_obj = false;
    let mut startup_obs_depth: usize = 0;

    // Track `executionVerification.variantId` by object_id in case V8 shares objects via ObjectReference.
    let mut exec_verif_variant_by_obj: HashMap<u32, String> = HashMap::new();
    let mut active_exec_verif_obj_id: Option<u32> = None;

    const EFF_PREFIX: &[&str] = &["pricing", "pricing", "effectiveMids"];
    const EFF_SOURCE_PREFIX: &[&str] = &["pricing", "pricing", "effectiveMids", "source"];
    const EFF_ENTRY_TOKENS_PREFIX: &[&str] =
        &["pricing", "pricing", "effectiveMids", "entryTokens"];
    const EFF_ROWS_PREFIX: &[&str] = &["pricing", "pricing", "effectiveMids", "rows"];
    const DISABLED_PREFIX: &[&str] = &["pricing", "disabledInstances"];
    const SIM_REJECT_POOLS_PREFIX: &[&str] = &["simRejects", "pools"];
    const STARTUP_ROWS_PREFIX: &[&str] = &["startup", "rows"];

    let extract_string = |tok: &V8Token| -> Result<Option<String>, String> {
        match tok {
            V8Token::OneByteString(b) => Ok(Some(one_byte_to_string(b))),
            V8Token::Utf8String(b) => Ok(Some(String::from_utf8_lossy(b).into_owned())),
            V8Token::TwoByteString(b) => Ok(Some(two_byte_to_string(b)?)),
            _ => Ok(None),
        }
    };

    let extract_u64 = |tok: &V8Token| -> Option<u64> {
        match tok {
            V8Token::Int32(n) if *n >= 0 => Some(*n as u64),
            V8Token::Uint32(n) => Some(u64::from(*n)),
            V8Token::DoubleBits(bits) => {
                let f = f64::from_bits(*bits);
                if f.is_finite() && f >= 0.0 && f.fract() == 0.0 && f <= (u64::MAX as f64) {
                    Some(f as u64)
                } else {
                    None
                }
            }
            V8Token::BigIntRaw {
                sign_negative: false,
                le_bytes,
            } => parse_bigint_u256(false, le_bytes).and_then(|u| u.try_into().ok()),
            _ => None,
        }
    };

    let extract_u256 = |tok: &V8Token| -> Result<Option<U256>, String> {
        match tok {
            V8Token::BigIntRaw {
                sign_negative,
                le_bytes,
            } => Ok(parse_bigint_u256(*sign_negative, le_bytes)),
            V8Token::Int32(n) if *n >= 0 => Ok(Some(U256::from(*n as u64))),
            V8Token::Uint32(n) => Ok(Some(U256::from(*n))),
            V8Token::DoubleBits(bits) => {
                let f = f64::from_bits(*bits);
                if f.is_finite() && f >= 0.0 && f.fract() == 0.0 && f <= (u128::MAX as f64) {
                    Ok(Some(U256::from(f as u128)))
                } else {
                    Ok(None)
                }
            }
            V8Token::OneByteString(_) | V8Token::Utf8String(_) | V8Token::TwoByteString(_) => {
                Ok(extract_string(tok)?.and_then(|s| parse_u256_decimal(&s)))
            }
            _ => Ok(None),
        }
    };

    stream_parse_v8(&mut buffered_hashing_reader, |tok| {
        match tok {
            V8Token::Version(_) | V8Token::Padding => return Ok(()),
            V8Token::EndObject { .. }
            | V8Token::EndDenseArray { .. }
            | V8Token::EndSparseArray { .. }
            | V8Token::EndMap { .. }
            | V8Token::EndSet { .. } => {
                let closing_depth = stack.len();
                // Finalize streaming objects before popping.
                if in_eff_rows_map {
                    if closing_depth == eff_rows_depth {
                        in_eff_rows_map = false;
                        active_map_key = None;
                        active_row = None;
                    } else if closing_depth == eff_rows_depth + 1 {
                        if let Some(row) = active_row.take() {
                            let map_key = active_map_key
                                .take()
                                .filter(|k| !k.is_empty())
                                .unwrap_or_else(|| row.edge_id.clone());
                            if !map_key.is_empty() {
                                rows.insert(map_key, row);
                            }
                        }
                    } else if closing_depth == eff_rows_depth + 2 {
                        active_exec_verif_obj_id = None;
                    }
                }
                if in_startup_rows {
                    if closing_depth == startup_rows_depth {
                        in_startup_rows = false;
                        active_startup_edge_id = None;
                        active_startup_obs = None;
                        in_startup_obs_obj = false;
                    } else if in_startup_obs_obj && closing_depth == startup_obs_depth {
                        in_startup_obs_obj = false;
                    } else if closing_depth == startup_rows_depth + 1 {
                        if let (Some(eid), Some(obs)) =
                            (active_startup_edge_id.take(), active_startup_obs.take())
                        {
                            if !eid.is_empty() {
                                startup_observations.insert(eid, obs);
                            }
                        }
                    }
                }

                stack.pop();
                if !key_path.is_empty() {
                    key_path.pop();
                }
                if let Some(parent) = stack.last_mut() {
                    parent.on_value_slot_consumed();
                }
                return Ok(());
            }
            _ => {}
        }

        // Check if the parent expects a key (Object property name / Map key / SparseArray key).
        let cur_stack_len = stack.len();
        if let Some(parent) = stack.last_mut() {
            match parent {
                StreamFrame::Object {
                    expecting_key,
                    current_key,
                } if *expecting_key => {
                    let k = match extract_string(tok)? {
                        Some(s) => s,
                        None => match tok {
                            V8Token::Int32(n) => n.to_string(),
                            V8Token::Uint32(n) => n.to_string(),
                            _ => String::new(),
                        },
                    };
                    *current_key = Some(k);
                    if let Some(slot) = key_path.last_mut() {
                        *slot = current_key.clone();
                    }
                    *expecting_key = false;
                    return Ok(());
                }
                StreamFrame::DenseArray {
                    length,
                    next_index,
                    expecting_extra_key,
                    current_extra_key,
                } if *expecting_extra_key && *next_index >= *length => {
                    let k = extract_string(tok)?.unwrap_or_default();
                    *current_extra_key = Some(k.clone());
                    if let Some(slot) = key_path.last_mut() {
                        *slot = Some(k);
                    }
                    *expecting_extra_key = false;
                    return Ok(());
                }
                StreamFrame::SparseArray { expecting_key } if *expecting_key => {
                    *expecting_key = false;
                    return Ok(());
                }
                StreamFrame::Map {
                    expecting_key,
                    current_key,
                } if *expecting_key => {
                    let k = extract_string(tok)?;
                    *current_key = k.clone();
                    if in_eff_rows_map && cur_stack_len == eff_rows_depth {
                        active_map_key = k;
                    }
                    *expecting_key = false;
                    return Ok(());
                }
                _ => {}
            }
        }

        // Now we are in a VALUE slot!
        match tok {
            V8Token::BeginObject { object_id } => {
                // Check if entering an `effectiveMids.rows` value object or its `executionVerification` child.
                if in_eff_rows_map && stack.len() == eff_rows_depth {
                    let mut row = RawContinuationRow::default();
                    if let Some(ref k) = active_map_key {
                        row.edge_id = k.clone();
                    }
                    active_row = Some(row);
                } else if in_eff_rows_map
                    && stack.len() == eff_rows_depth + 1
                    && stack.last().and_then(StreamFrame::current_field_name)
                        == Some("executionVerification")
                {
                    active_exec_verif_obj_id = Some(*object_id);
                } else if in_startup_rows
                    && stack.len() == startup_rows_depth + 2
                    && stack.last().and_then(StreamFrame::current_field_name) == Some("observation")
                {
                    in_startup_obs_obj = true;
                    startup_obs_depth = stack.len() + 1;
                    active_startup_obs = Some(StartupObservationInfo::default());
                }

                stack.push(StreamFrame::Object {
                    expecting_key: true,
                    current_key: None,
                });
                key_path.push(None);
                return Ok(());
            }
            V8Token::BeginDenseArray { length, .. } => {
                if path_matches(&key_path, STARTUP_ROWS_PREFIX) {
                    in_startup_rows = true;
                    startup_rows_depth = stack.len() + 1;
                }
                stack.push(StreamFrame::DenseArray {
                    length: *length,
                    next_index: 0,
                    expecting_extra_key: true,
                    current_extra_key: None,
                });
                key_path.push(None);
                return Ok(());
            }
            V8Token::BeginSparseArray { .. } => {
                stack.push(StreamFrame::SparseArray {
                    expecting_key: true,
                });
                key_path.push(None);
                return Ok(());
            }
            V8Token::BeginMap { .. } => {
                if path_matches(&key_path, EFF_ROWS_PREFIX) {
                    in_eff_rows_map = true;
                    eff_rows_depth = stack.len() + 1;
                }
                stack.push(StreamFrame::Map {
                    expecting_key: true,
                    current_key: None,
                });
                key_path.push(None);
                return Ok(());
            }
            V8Token::BeginSet { .. } => {
                stack.push(StreamFrame::Set);
                key_path.push(None);
                return Ok(());
            }
            _ => {}
        }

        // Primitive or ObjectReference value inside current container.
        let depth = stack.len();
        if depth == 1 {
            if stack.last().and_then(StreamFrame::current_field_name) == Some("identity") {
                if let Some(s) = extract_string(tok)? {
                    identity = Some(s);
                }
            }
        } else if in_eff_rows_map {
            if depth == eff_rows_depth + 1 {
                if let (Some(field), Some(row)) = (
                    stack.last().and_then(StreamFrame::current_field_name),
                    active_row.as_mut(),
                ) {
                    match field {
                        "edgeId" => {
                            if let Some(s) = extract_string(tok)? {
                                row.edge_id = s;
                            }
                        }
                        "instanceKey" => {
                            if let Some(s) = extract_string(tok)? {
                                row.instance_key = s;
                            }
                        }
                        "status" => {
                            if let Some(s) = extract_string(tok)? {
                                row.status = s;
                            }
                        }
                        "tokenIn" => {
                            if let Some(s) = extract_string(tok)? {
                                row.token_in = s.to_ascii_lowercase();
                            }
                        }
                        "tokenOut" => {
                            if let Some(s) = extract_string(tok)? {
                                row.token_out = s.to_ascii_lowercase();
                            }
                        }
                        "amountIn" => {
                            row.amount_in = extract_u256(tok)?;
                        }
                        "amountOut" => {
                            row.amount_out = extract_u256(tok)?;
                        }
                        "amountSpent" => {
                            row.amount_spent = extract_u256(tok)?;
                        }
                        "executionVerification" => {
                            if let V8Token::ObjectReference(ref_id) = tok {
                                if let Some(vid) = exec_verif_variant_by_obj.get(ref_id) {
                                    row.variant_id = Some(vid.clone());
                                }
                            }
                        }
                        _ => {}
                    }
                }
            } else if depth == eff_rows_depth + 2
                && active_exec_verif_obj_id.is_some()
                && stack.last().and_then(StreamFrame::current_field_name) == Some("variantId")
            {
                if let Some(vid) = extract_string(tok)? {
                    if let Some(row) = active_row.as_mut() {
                        row.variant_id = Some(vid.clone());
                    }
                    if let Some(oid) = active_exec_verif_obj_id {
                        exec_verif_variant_by_obj.insert(oid, vid);
                    }
                }
            }
        } else if in_startup_rows {
            if depth == startup_rows_depth + 1 {
                if let Some(StreamFrame::DenseArray { next_index: 0, .. }) = stack.last() {
                    if let Some(eid) = extract_string(tok)? {
                        active_startup_edge_id = Some(eid);
                    }
                }
            } else if in_startup_obs_obj && depth == startup_obs_depth {
                if let (Some(field), Some(obs)) = (
                    stack.last().and_then(StreamFrame::current_field_name),
                    active_startup_obs.as_mut(),
                ) {
                    match field {
                        "status" => {
                            if let Some(s) = extract_string(tok)? {
                                obs.status = s;
                            }
                        }
                        "actualAmountIn" => {
                            if let Some(v) = extract_u256(tok)? {
                                obs.amount_in = Some(v);
                            }
                        }
                        "expectedAmountIn" => {
                            if obs.amount_in.is_none() {
                                if let Some(v) = extract_u256(tok)? {
                                    obs.amount_in = Some(v);
                                }
                            }
                        }
                        "actualAmountOut" => {
                            obs.amount_out = extract_u256(tok)?;
                        }
                        "actualAmountSpent" => {
                            obs.amount_spent = extract_u256(tok)?;
                        }
                        "failureStage" => {
                            obs.failure_stage = extract_string(tok)?;
                        }
                        _ => {}
                    }
                }
            }
        } else if key_path.len() == 4 && path_starts_with(&key_path, EFF_PREFIX) {
            if let Some(field) = stack.last().and_then(StreamFrame::current_field_name) {
                match field {
                    "maxInputPathHops" => {
                        if let Some(v) = extract_u64(tok) {
                            max_input_path_hops = v;
                        }
                    }
                    "referenceWethInput" => {
                        if let Some(v) = extract_u256(tok)? {
                            reference_weth_input = v;
                        }
                    }
                    _ => {}
                }
            }
        } else if key_path.len() == 5 && path_starts_with(&key_path, EFF_SOURCE_PREFIX) {
            if let Some(field) = stack.last().and_then(StreamFrame::current_field_name) {
                match field {
                    "number" => {
                        if let Some(n) = extract_u64(tok) {
                            source_number = n;
                        }
                    }
                    "hash" => {
                        if let Some(s) = extract_string(tok)? {
                            source_hash = s.to_ascii_lowercase();
                        }
                    }
                    "generation" => {
                        if let Some(g) = extract_u64(tok) {
                            source_generation = g;
                        }
                    }
                    _ => {}
                }
            }
        } else if key_path.len() == 5 && path_starts_with(&key_path, EFF_ENTRY_TOKENS_PREFIX) {
            if let Some(s) = extract_string(tok)? {
                entry_tokens.push(s.to_ascii_lowercase());
            }
        } else if key_path.len() == 3 && path_starts_with(&key_path, DISABLED_PREFIX) {
            if let Some(s) = extract_string(tok)? {
                disabled_instances.push(s);
            }
        } else if key_path.len() == 3 && path_starts_with(&key_path, SIM_REJECT_POOLS_PREFIX) {
            if let Some(s) = extract_string(tok)? {
                sim_reject_pools.push(s);
            }
        }

        if let Some(parent) = stack.last_mut() {
            parent.on_value_slot_consumed();
        }
        Ok(())
    })?;

    let actual_sha = hex::encode(buffered_hashing_reader.into_inner().hasher.finalize());
    if actual_sha != declared_sha {
        return Err(format!(
            "baseline checksum mismatch in {}: declared={declared_sha}, actual={actual_sha}",
            path.display()
        ));
    }

    let hash_b256 = source_hash.parse::<B256>().unwrap_or(B256::ZERO);
    Ok(StreamedBaselineData {
        identity,
        source: BlockSourceAnchor {
            number: source_number,
            hash: hash_b256,
            generation: source_generation,
        },
        max_input_path_hops,
        reference_weth_input,
        entry_tokens,
        rows,
        disabled_instances,
        sim_reject_pools,
        startup_observations,
    })
}

fn status_to_str(status: EffectiveMidStatus) -> &'static str {
    match status {
        EffectiveMidStatus::Quoted => "quoted",
        EffectiveMidStatus::MissingValuation => "missing-valuation",
        EffectiveMidStatus::QuoteFailed => "quote-failed",
        EffectiveMidStatus::Unsupported => "unsupported",
        EffectiveMidStatus::DisabledForRun => "disabled-for-run",
        EffectiveMidStatus::NoOutput => "no-output",
        EffectiveMidStatus::Cancelled => "cancelled",
    }
}

/// Loads the complete offline continuation snapshot (`current.bin` -> `baseline-*.bin` ->
/// `delta-1..N.bin`) and resolves ALL active quoted edges against `edges_by_id`.
///
/// Mirrors `quoted-edge-funnel-gate.ts::loadContinuationSnapshotOffline` 1:1 while streaming
/// `baseline-*.bin` in pure Rust without materializing a gigabyte DOM.
pub fn load_continuation_snapshot_offline(
    continuation_dir: &Path,
    edges_by_id: &HashMap<String, &SqlPriceEdge>,
) -> Result<OfflineContinuationSnapshot, String> {
    let cur_path = continuation_dir.join("current.bin");
    if !cur_path.is_file() {
        return Err(format!(
            "missing current.bin in continuation dir '{}'",
            continuation_dir.display()
        ));
    }
    let (_, env) = read_journal_envelope(&cur_path)?;
    let ptr = env
        .pointer
        .ok_or_else(|| format!("current.bin has null pointer in {}", continuation_dir.display()))?;
    if ptr.version != 2 {
        return Err(format!(
            "unsupported continuation pointer version {} in {}",
            ptr.version,
            continuation_dir.display()
        ));
    }

    let base_path = continuation_dir.join(&ptr.baseline.file);
    let mut base = stream_extract_baseline(&base_path, Some(&ptr.baseline.digest))?;
    if let Some(ref id) = base.identity {
        if id != &ptr.identity {
            return Err(format!(
                "baseline identity mismatch: pointer={} vs file={id}",
                ptr.identity
            ));
        }
    }

    let baseline_block = base.source.number;
    let mut pool_origins: HashMap<String, RawContinuationRow> = HashMap::with_capacity(110_000);
    for (k, row) in &base.rows {
        if row.status == "quoted" {
            pool_origins.insert(k.clone(), row.clone());
        }
    }

    let mut disabled_edge_ids: HashSet<String> = base
        .disabled_instances
        .iter()
        .map(|s| parse_disabled_instance_edge_id(s))
        .collect();
    let mut sim_reject_pools: HashSet<String> = base.sim_reject_pools.into_iter().collect();

    // Walk delta chain head -> delta-1, then replay in ascending order (delta-1 .. head).
    let mut delta_chain = Vec::new();
    let mut cursor = ptr.head;
    while let Some(head_ref) = cursor {
        let delta_path = continuation_dir.join(&head_ref.file);
        let (digest, rec) = read_continuation_delta(&delta_path)?;
        if digest != head_ref.digest {
            return Err(format!(
                "delta {} digest mismatch: expected {}, got {digest}",
                head_ref.file, head_ref.digest
            ));
        }
        if rec.identity != ptr.identity {
            return Err(format!(
                "delta {} identity mismatch: expected {}, got {}",
                head_ref.file, ptr.identity, rec.identity
            ));
        }
        let prev = rec.previous_ptr.clone();
        delta_chain.push(rec);
        cursor = prev;
    }
    delta_chain.reverse();
    let delta_count = delta_chain.len();

    let mut recent_delta_quotes: Vec<(u64, String, U256, U256)> = Vec::new();
    let mut source = base.source;
    let mut max_input_path_hops = base.max_input_path_hops;
    let mut reference_weth_input = base.reference_weth_input;

    for rec in delta_chain {
        source = rec.source;
        if let Some(hops) = rec.max_input_path_hops {
            max_input_path_hops = hops;
        }
        if let Some(ref_weth) = rec.reference_weth_input {
            reference_weth_input = ref_weth;
        }
        for key in &rec.removals {
            base.rows.remove(key);
            pool_origins.remove(key);
        }
        for key in &rec.dirty_unfunded {
            pool_origins.remove(key);
        }
        for upd in &rec.updates {
            let status_s = status_to_str(upd.status).to_string();
            let raw_row = RawContinuationRow {
                edge_id: upd.edge_id.clone(),
                instance_key: upd.instance_key.clone(),
                status: status_s.clone(),
                token_in: format_addr_lower(upd.token_in),
                token_out: format_addr_lower(upd.token_out),
                amount_in: upd.amount_in,
                amount_out: upd.amount_out,
                amount_spent: upd.amount_spent,
                variant_id: upd
                    .execution_verification
                    .as_ref()
                    .and_then(|v| v.variant_id.clone()),
            };
            if upd.status == EffectiveMidStatus::Quoted {
                if let (Some(ai), Some(ao)) = (upd.amount_in, upd.amount_out) {
                    if ai > U256::ZERO && ao > U256::ZERO {
                        recent_delta_quotes.push((source.number, upd.edge_id.clone(), ai, ao));
                    }
                }
                pool_origins.insert(upd.edge_id.clone(), raw_row.clone());
            } else if upd.status != EffectiveMidStatus::MissingValuation {
                pool_origins.remove(&upd.edge_id);
            }
            base.rows.insert(upd.edge_id.clone(), raw_row);
        }
        for id in &rec.reopened_disabled {
            disabled_edge_ids.remove(&parse_disabled_instance_edge_id(id));
        }
        for id in &rec.disabled {
            disabled_edge_ids.insert(parse_disabled_instance_edge_id(id));
        }
        for pool in &rec.sim_reject_pools {
            sim_reject_pools.insert(pool.clone());
        }
    }

    // Normalize entryTokens identically to TS `normalizeEffectiveEntryTokens(effective.entryTokens, WETH)`.
    let weth_str = canonical_mainnet_weth();
    let entry_tokens: BTreeSet<String> =
        normalize_effective_entry_tokens(Some(&base.entry_tokens), &weth_str)
            .unwrap_or_default()
            .into_iter()
            .collect();

    let mut quoted_rows: BTreeMap<String, QuotedEdgeInfo> = BTreeMap::new();
    let mut row_status_by_edge_id: HashMap<String, String> = HashMap::with_capacity(base.rows.len());
    let mut continuation_rows_by_selector: BTreeMap<String, usize> = BTreeMap::new();

    let mut add_quoted = |id: &str, row: &RawContinuationRow| {
        let Some(amount_in) = row.amount_in else {
            return;
        };
        let Some(amount_out) = row.amount_out else {
            return;
        };
        if amount_in.is_zero() || amount_out.is_zero() {
            return;
        }
        let meta = edges_by_id.get(id).copied();
        let selector = meta
            .map(|m| m.selector.to_ascii_lowercase())
            .unwrap_or_default();
        let token_in = if !row.token_in.is_empty() {
            row.token_in.clone()
        } else {
            meta.map(|m| format_addr_lower(m.token_in))
                .unwrap_or_default()
        };
        let token_out = if !row.token_out.is_empty() {
            row.token_out.clone()
        } else {
            meta.map(|m| format_addr_lower(m.token_out))
                .unwrap_or_default()
        };
        let pool_key = meta
            .map(edge_pool_key)
            .unwrap_or_else(|| {
                if !row.instance_key.is_empty() {
                    row.instance_key.to_ascii_lowercase()
                } else {
                    id.to_ascii_lowercase()
                }
            });
        let program_key = extract_verified_row_program_binding(row.variant_id.as_deref());
        quoted_rows.insert(
            id.to_string(),
            QuotedEdgeInfo {
                edge_id: id.to_string(),
                selector,
                token_in,
                token_out,
                pool_key,
                amount_in,
                amount_out,
                amount_spent: row.amount_spent,
                variant_id: row.variant_id.clone(),
                program_key,
            },
        );
    };

    for (id, row) in &base.rows {
        row_status_by_edge_id.insert(id.clone(), row.status.clone());
        if let Some(meta) = edges_by_id.get(id.as_str()) {
            *continuation_rows_by_selector
                .entry(meta.selector.to_ascii_lowercase())
                .or_insert(0) += 1;
        }
        if row.status == "quoted" {
            add_quoted(id, row);
        } else if row.status == "missing-valuation" {
            if let Some(origin) = pool_origins.get(id) {
                if origin.status == "quoted" {
                    add_quoted(id, origin);
                }
            }
        }
    }
    for (id, origin) in &pool_origins {
        if !base.rows.contains_key(id) && origin.status == "quoted" {
            add_quoted(id, origin);
        }
    }

    Ok(OfflineContinuationSnapshot {
        identity: ptr.identity,
        source,
        baseline_file: ptr.baseline.file,
        baseline_block,
        delta_count,
        max_input_path_hops,
        reference_weth_input,
        entry_tokens,
        quoted_rows,
        row_status_by_edge_id,
        continuation_rows_by_selector,
        disabled_edge_ids,
        sim_reject_pools,
        startup_observations: base.startup_observations,
        recent_delta_quotes,
    })
}
