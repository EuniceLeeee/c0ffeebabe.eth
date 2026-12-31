//! Pure-Rust 4-channel JSON-RPC & EIP-1559 RLP wire payload encoders (`#![forbid(unsafe_code)]`).
//!
//! Zero-JSON-Value typed port of `submitter.ts`, `builder-bundle-channel.ts`,
//! `mev-share-channel.ts`, `mev-blocker-source.ts`, `servo-channel.ts`, `servo-source.ts`,
//! `builder-observations.ts`, and ethers v6 EIP-1559/EIP-191 signing (`729c7db1`), verified
//! 1:1 byte-exact via `/rust-anything gate`.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::fmt;
use std::str::FromStr;
use std::sync::OnceLock;
use std::sync::atomic::{Ordering, compiler_fence};

use alloy_primitives::{Address, B256, U256, keccak256};
use alloy_rlp::{Encodable, Header};
use secp256k1::{Message, PublicKey, Secp256k1, SecretKey, SignOnly};
use serde::de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use sha2::{Digest, Sha256};

const MAX_SAFE_INTEGER_U64: u64 = 9_007_199_254_740_991;

/// Default OFA multi-block target span (`SEARCHER_OFA_TARGET_BLOCK_SPAN`, `C14.2`).
pub const DEFAULT_OFA_TARGET_BLOCK_SPAN: u64 = 2;
/// Minimum allowed OFA target block span (`1` = exact single-block behavior).
pub const MIN_OFA_TARGET_BLOCK_SPAN: u64 = 1;
/// Maximum allowed OFA target block span (`3` = `B..=B+2`).
pub const MAX_OFA_TARGET_BLOCK_SPAN: u64 = 3;
/// Maximum character length of sanitized HTTP error body snippets (`R1-P0-1`).
pub const MAX_HTTP_ERROR_SNIPPET_CHARS: usize = 160;

/// Clamps an OFA `targetBlockSpan` into `1..=3` (`MIN_OFA_TARGET_BLOCK_SPAN..=MAX_OFA_TARGET_BLOCK_SPAN`).
pub const fn clamp_ofa_target_block_span(span: u64) -> u64 {
    if span < MIN_OFA_TARGET_BLOCK_SPAN {
        MIN_OFA_TARGET_BLOCK_SPAN
    } else if span > MAX_OFA_TARGET_BLOCK_SPAN {
        MAX_OFA_TARGET_BLOCK_SPAN
    } else {
        span
    }
}

/// Sanitizes an HTTP error response body for structured diagnostics (`R1-P0-1`):
/// - Strips newlines, tabs, and control characters (collapsing consecutive whitespace).
/// - Redacts common credential/secret patterns (`Bearer ...`, `Authorization: ...`,
///   `X-API-Key: ...`, `X-Flashbots-Signature: ...`, `api_key=...`, `token=...`, `secret=...`,
///   `private_key=...`, `password=...`, `key=...`).
/// - Bounds output strictly to `<= 160` characters (`MAX_HTTP_ERROR_SNIPPET_CHARS`).
pub fn sanitize_http_error_body_snippet(body: &str) -> String {
    let mut normalized = String::with_capacity(body.len().min(512));
    let mut prev_space = true;
    for ch in body.chars() {
        if ch.is_control() || ch.is_whitespace() {
            if !prev_space {
                normalized.push(' ');
                prev_space = true;
            }
        } else {
            normalized.push(ch);
            prev_space = false;
        }
        if normalized.len() >= 1024 {
            break;
        }
    }
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    let tokens: Vec<&str> = trimmed.split(' ').collect();
    let mut redacted = String::with_capacity(trimmed.len().min(MAX_HTTP_ERROR_SNIPPET_CHARS + 16));
    let mut i = 0usize;
    while i < tokens.len() {
        if !redacted.is_empty() {
            redacted.push(' ');
        }
        let tok = tokens[i];
        let tok_lower = tok.to_ascii_lowercase();
        if tok_lower == "authorization:"
            && tokens
                .get(i + 1)
                .is_some_and(|next| next.eq_ignore_ascii_case("bearer"))
            && i + 2 < tokens.len()
        {
            redacted.push_str(tok);
            redacted.push_str(" Bearer [REDACTED]");
            i += 3;
            continue;
        }
        if tok_lower == "bearer"
            || tok_lower == "authorization:"
            || tok_lower == "x-api-key:"
            || tok_lower == "x-flashbots-signature:"
        {
            redacted.push_str(tok);
            if i + 1 < tokens.len() {
                redacted.push_str(" [REDACTED]");
                i += 2;
                continue;
            }
            i += 1;
            continue;
        }
        let mut replaced_kv = false;
        for sep in ['=', ':'] {
            if let Some((k, v)) = tok.split_once(sep) {
                let key_tail = k
                    .rsplit(['?', '&', '/'])
                    .next()
                    .unwrap_or(k)
                    .trim_matches(|c: char| matches!(c, '"' | '\'' | '{' | '[' | '('))
                    .to_ascii_lowercase();
                let is_secret_key = matches!(
                    key_tail.as_str(),
                    "api_key"
                        | "apikey"
                        | "x-api-key"
                        | "x-flashbots-signature"
                        | "authorization"
                        | "token"
                        | "access_token"
                        | "secret"
                        | "password"
                        | "private_key"
                        | "privatekey"
                        | "key"
                );
                if is_secret_key && !v.is_empty() {
                    redacted.push_str(k);
                    redacted.push(sep);
                    redacted.push_str("[REDACTED]");
                    replaced_kv = true;
                    break;
                }
            }
        }
        if !replaced_kv {
            redacted.push_str(tok);
        }
        i += 1;
    }

    if redacted.chars().count() <= MAX_HTTP_ERROR_SNIPPET_CHARS {
        redacted
    } else {
        let mut out: String = redacted
            .chars()
            .take(MAX_HTTP_ERROR_SNIPPET_CHARS.saturating_sub(3))
            .collect();
        out.push_str("...");
        out
    }
}

/// Formats an HTTP error classification reason preserving a sanitized bounded snippet (`<= 160`
/// chars) whenever `body` contains non-empty diagnostic text.
pub fn format_http_error_with_body_snippet(status: u16, body: &str) -> String {
    let snippet = sanitize_http_error_body_snippet(body);
    if snippet.is_empty() {
        format!("http_error:{status}")
    } else {
        format!("http_error:{status}:{snippet}")
    }
}

/// Half of secp256k1 curve order `N / 2` for EIP-2 canonical low-S check.
const SECP256K1_HALF_ORDER: U256 = U256::from_be_bytes([
    0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    0x5d, 0x57, 0x6e, 0x73, 0x57, 0xa4, 0x50, 0x1d, 0xdf, 0xe9, 0x2f, 0x46, 0x68, 0x1b, 0x20, 0xa0,
]);

const EIP191_PREFIX_66: &[u8; 28] = b"\x19Ethereum Signed Message:\n66";

static SECP_SIGN: OnceLock<Secp256k1<SignOnly>> = OnceLock::new();

#[inline]
fn secp_ctx() -> &'static Secp256k1<SignOnly> {
    SECP_SIGN.get_or_init(Secp256k1::signing_only)
}

#[inline]
fn zeroize_safe(buf: &mut [u8]) {
    buf.fill(0);
    std::hint::black_box(&*buf);
    compiler_fence(Ordering::SeqCst);
}

#[inline]
fn trim_js(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

fn is_rfc4122_uuid(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 36 {
        return false;
    }
    for (i, &c) in b.iter().enumerate() {
        if matches!(i, 8 | 13 | 18 | 23) {
            if c != b'-' {
                return false;
            }
        } else if !c.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

fn is_hash32_prefixed(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 66
        && b[0] == b'0'
        && (b[1] == b'x' || b[1] == b'X')
        && b[2..].iter().all(u8::is_ascii_hexdigit)
}

fn is_zero_hash32_lower(s: &str) -> bool {
    s.strip_prefix("0x")
        .is_some_and(|hex| hex.len() == 64 && hex.bytes().all(|b| b == b'0'))
}

fn is_hash32_maybe_prefixed(s: &str) -> bool {
    let body = s
        .strip_prefix("0x")
        .or_else(|| s.strip_prefix("0X"))
        .unwrap_or(s);
    body.len() == 64 && body.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_raw_tx_hex(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 12 && b[0] == b'0' && b[1] == b'x' && b[2..].iter().all(u8::is_ascii_hexdigit)
}

fn uuid_v5_from_sha256(prefix: &str, payload: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(prefix.as_bytes());
    hasher.update(payload.as_bytes());
    let digest = hasher.finalize();
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let h = hex::encode(bytes);
    format!(
        "{}-{}-{}-{}-{}",
        &h[0..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..32]
    )
}

/// Deterministic Builder `replacementUuid` derivation matching `encodeBuilderWireReplacementUuid`.
pub fn encode_builder_wire_replacement_uuid(logical_key: &str, domain: &str) -> String {
    uuid_v5_from_sha256(
        &format!("mev-builder-replacement-v1|{domain}|"),
        logical_key,
    )
}

/// Deterministic MEV-Share `replacementUuid` derivation matching `encodeMevShareWireReplacementUuid`.
pub fn encode_mev_share_wire_replacement_uuid(logical_key: &str) -> String {
    let trimmed = trim_js(logical_key);
    if is_rfc4122_uuid(trimmed) {
        trimmed.to_ascii_lowercase()
    } else {
        uuid_v5_from_sha256("mev-share-replacement-v1|", trimmed)
    }
}

/// Deterministic SERVO 2.0 `replacementUuid` derivation matching `encodeServoWireReplacementUuid`.
pub fn encode_servo_wire_replacement_uuid(logical_key: &str) -> String {
    let trimmed = trim_js(logical_key);
    if is_rfc4122_uuid(trimmed) {
        trimmed.to_ascii_lowercase()
    } else {
        uuid_v5_from_sha256("mev-servo-replacement-v1|", trimmed)
    }
}

#[derive(Serialize)]
struct JsonRpcRequest<'a, P: Serialize> {
    jsonrpc: &'static str,
    id: u64,
    method: &'static str,
    params: P,
    #[serde(skip)]
    _marker: std::marker::PhantomData<&'a ()>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EthSendBundleParam<'a> {
    txs: &'a [String],
    block_number: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    replacement_uuid: Option<&'a str>,
    #[serde(rename = "replacementSeqNumber", skip_serializing_if = "Option::is_none")]
    pub replacement_seq_number: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reverting_tx_hashes: Option<&'a [String]>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EthCancelBundleParam<'a> {
    replacement_uuid: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MevShareInclusion<'a> {
    block: &'a str,
    max_block: &'a str,
}

#[derive(Serialize)]
#[serde(untagged)]
enum MevShareBodyItem<'a> {
    Hash {
        hash: String,
    },
    Tx {
        tx: &'a str,
        #[serde(rename = "canRevert")]
        can_revert: bool,
    },
}

#[derive(Serialize)]
struct MevSharePrivacy<'a> {
    builders: &'a [String],
}

#[derive(Serialize)]
struct MevShareBundleParam<'a> {
    version: &'static str,
    inclusion: MevShareInclusion<'a>,
    body: Vec<MevShareBodyItem<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    privacy: Option<MevSharePrivacy<'a>>,
}

/// Official Flashbots MEV-Share registered builder names (respecting exact Flashbots casing).
///
/// Used as the default Bundle A (`overlay_builder_stream == None`) `privacy.builders` target list
/// when no explicit override is configured. Excludes dead `rsync` (`R1-P0-5`) while preserving
/// active Flashbots/BuilderNet, Beaverbuild, Titan, builder0x69, and f1b.io routing.
pub const DEFAULT_MEV_SHARE_PRIVACY_BUILDERS: &[&str] = &[
    "flashbots",
    "beaverbuild.org",
    "Titan",
    "builder0x69",
    "f1b.io",
];

/// Returns the default full Flashbots MEV-Share `privacy.builders` list for Bundle A submissions.
pub fn default_mev_share_privacy_builders() -> Vec<String> {
    DEFAULT_MEV_SHARE_PRIVACY_BUILDERS
        .iter()
        .map(|s| (*s).to_string())
        .collect()
}

/// Returns the default stream-name -> canonical Flashbots MEV-Share builder name map for Bundle B
/// single-builder targeting (respecting exact Flashbots casing, e.g. `"Titan"`).
pub fn default_mev_share_stream_builder_map() -> BTreeMap<String, String> {
    BTreeMap::from([
        ("titan-eu".to_string(), "Titan".to_string()),
        ("titan".to_string(), "Titan".to_string()),
        ("beaverbuild".to_string(), "beaverbuild.org".to_string()),
        ("buildernet".to_string(), "flashbots".to_string()),
        ("rsync".to_string(), "rsync".to_string()),
        ("flashbots".to_string(), "flashbots".to_string()),
    ])
}

fn builtin_mev_share_builder_for_stream(stream_lower: &str) -> Option<&'static str> {
    match stream_lower {
        "titan-eu" | "titan" => Some("Titan"),
        "beaverbuild" => Some("beaverbuild.org"),
        "buildernet" | "flashbots" => Some("flashbots"),
        "rsync" => Some("rsync"),
        _ => None,
    }
}

/// Resolves Flashbots MEV-Share `privacy.builders` for a submission:
///
/// - **Bundle A (`overlay_builder_stream == None`)**: returns the configured full MEV-Share
///   `default_builders` list (trimmed, deduplicated preserving order & exact Flashbots casing).
///   Fails closed with `Err` if `default_builders` contains no non-empty builder names.
/// - **Bundle B (`overlay_builder_stream == Some(stream)`)**: maps `stream` to a single canonical
///   Flashbots MEV-Share builder name using `stream_to_builder_map` first (allowing config
///   overrides/extensions or explicit disabling via an empty value), falling back to the built-in
///   map (`titan-eu`/`titan` -> `"Titan"`, `beaverbuild` -> `"beaverbuild.org"`, `rsync` ->
///   `"rsync"`, `flashbots` -> `"flashbots"`).
///
/// **Fail-Closed Invariant**: if `overlay_builder_stream` is `Some(stream)` and cannot be mapped
/// (e.g. `"bombora"` unless explicitly configured, or blank), returns `Err(...)` — NEVER falls
/// back to `default_builders` and NEVER leaks private overlay state to unrelated builders.
pub fn resolve_mev_share_privacy_builders(
    overlay_builder_stream: Option<&str>,
    default_builders: &[String],
    stream_to_builder_map: &BTreeMap<String, String>,
) -> Result<Vec<String>, String> {
    match overlay_builder_stream {
        None => {
            let mut out = Vec::with_capacity(default_builders.len());
            for entry in default_builders {
                let trimmed = entry.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if !out.iter().any(|existing| existing == trimmed) {
                    out.push(trimmed.to_string());
                }
            }
            if out.is_empty() {
                return Err(
                    "mev_share_empty_privacy_builders: Bundle A requires at least one configured MEV-Share builder"
                        .to_string(),
                );
            }
            Ok(out)
        }
        Some(raw_stream) => {
            let trimmed = raw_stream.trim();
            if trimmed.is_empty() {
                return Err(
                    "mev_share_unmapped_overlay_builder_stream: overlay_builder_stream is empty"
                        .to_string(),
                );
            }
            let lower = trimmed.to_ascii_lowercase();
            let configured_match = stream_to_builder_map
                .get(trimmed)
                .or_else(|| stream_to_builder_map.get(&lower))
                .or_else(|| {
                    stream_to_builder_map
                        .iter()
                        .find(|(k, _)| k.trim().eq_ignore_ascii_case(trimmed))
                        .map(|(_, v)| v)
                });
            if let Some(mapped) = configured_match {
                let canonical = mapped.trim();
                if canonical.is_empty() {
                    return Err(format!(
                        "mev_share_unmapped_overlay_builder_stream: overlay stream '{trimmed}' is explicitly disabled in MEV-Share builder map"
                    ));
                }
                return Ok(vec![canonical.to_string()]);
            }
            if let Some(builtin) = builtin_mev_share_builder_for_stream(&lower) {
                return Ok(vec![builtin.to_string()]);
            }
            Err(format!(
                "mev_share_unmapped_overlay_builder_stream: no MEV-Share privacy builder mapping for overlay stream '{trimmed}'"
            ))
        }
    }
}

/// Shapes a builder `eth_sendBundle` JSON-RPC 2.0 wire payload matching `shapeBuilderBundleWirePayload`.
/// Returns `Ok(None)` when `reverting_tx_hashes` is non-empty and unsupported by the builder.
pub fn shape_builder_bundle_json_rpc(
    txs: &[String],
    block_number_hex: &str,
    replacement_uuid: Option<&str>,
    reverting_tx_hashes: Option<&[String]>,
    supports_replacement_uuid: bool,
    supports_reverting_tx_hashes: bool,
) -> Result<Option<String>, String> {
    shape_builder_bundle_json_rpc_with_seq(
        txs,
        block_number_hex,
        replacement_uuid,
        None,
        reverting_tx_hashes,
        supports_replacement_uuid,
        supports_reverting_tx_hashes,
    )
}

/// Shapes a builder `eth_sendBundle` JSON-RPC 2.0 wire payload with optional monotonic
/// `replacementSeqNumber` (anti-reorder protection for builders supporting `replacementUuid`,
/// such as Titan). Emits `"replacementSeqNumber"` only when `supports_replacement_uuid` is `true`,
/// `replacement_uuid` is non-empty, and `replacement_seq_number` is `Some(seq)`.
pub fn shape_builder_bundle_json_rpc_with_seq(
    txs: &[String],
    block_number_hex: &str,
    replacement_uuid: Option<&str>,
    replacement_seq_number: Option<u64>,
    reverting_tx_hashes: Option<&[String]>,
    supports_replacement_uuid: bool,
    supports_reverting_tx_hashes: bool,
) -> Result<Option<String>, String> {
    if !supports_reverting_tx_hashes && reverting_tx_hashes.is_some_and(|v| !v.is_empty()) {
        return Ok(None);
    }
    let omit_uuid = !supports_replacement_uuid;
    let omit_rev = !supports_reverting_tx_hashes;
    let effective_uuid = if omit_uuid { None } else { replacement_uuid };
    let effective_seq = if effective_uuid.is_some_and(|s| !s.is_empty()) {
        replacement_seq_number
    } else {
        None
    };
    let param = EthSendBundleParam {
        txs,
        block_number: block_number_hex,
        replacement_uuid: effective_uuid,
        replacement_seq_number: effective_seq,
        reverting_tx_hashes: if omit_rev { None } else { reverting_tx_hashes },
    };
    let req = JsonRpcRequest {
        jsonrpc: "2.0",
        id: 1,
        method: "eth_sendBundle",
        params: [param],
        _marker: std::marker::PhantomData,
    };
    serde_json::to_string(&req)
        .map(Some)
        .map_err(|e| format!("serialize eth_sendBundle: {e}"))
}

/// Encodes `eth_cancelBundle` JSON-RPC 2.0 wire payload with explicit JSON-RPC `id`.
pub fn encode_builder_cancel_json_rpc_with_id(
    id: u64,
    replacement_uuid: &str,
) -> Result<String, String> {
    let req = JsonRpcRequest {
        jsonrpc: "2.0",
        id,
        method: "eth_cancelBundle",
        params: [EthCancelBundleParam { replacement_uuid }],
        _marker: std::marker::PhantomData,
    };
    serde_json::to_string(&req).map_err(|e| format!("serialize eth_cancelBundle: {e}"))
}

/// Encodes `eth_cancelBundle` JSON-RPC 2.0 wire payload byte-exact vs `cancelBundleAtBuilder`.
pub fn encode_builder_cancel_json_rpc(replacement_uuid: &str) -> Result<String, String> {
    encode_builder_cancel_json_rpc_with_id(1, replacement_uuid)
}

/// Encodes Flashbots MEV-Share `mev_sendBundle` JSON-RPC 2.0 payload byte-exact vs `mev-share-channel.ts`
/// (omits `privacy`; use [`encode_mev_share_send_bundle_json_rpc_with_privacy`] to set `privacy.builders`).
pub fn encode_mev_share_send_bundle_json_rpc(
    victim_hashes: &[String],
    signed_backrun_raw_tx: &str,
    target_block: u64,
) -> Result<String, String> {
    encode_mev_share_send_bundle_json_rpc_with_privacy(
        victim_hashes,
        signed_backrun_raw_tx,
        target_block,
        None,
    )
}

/// Encodes Flashbots MEV-Share `mev_sendBundle` JSON-RPC 2.0 payload with optional
/// `privacy.builders` routing targets (single-block `maxBlock == block`).
///
/// - `builders == None`: omits the `privacy` object completely.
/// - `builders == Some(list)`: emits `"privacy":{"builders":[...]}` and fails closed if `list` is
///   empty or contains any blank builder name.
pub fn encode_mev_share_send_bundle_json_rpc_with_privacy(
    victim_hashes: &[String],
    signed_backrun_raw_tx: &str,
    target_block: u64,
    builders: Option<&[String]>,
) -> Result<String, String> {
    encode_mev_share_send_bundle_json_rpc_with_privacy_and_span(
        victim_hashes,
        signed_backrun_raw_tx,
        target_block,
        1,
        builders,
    )
}

/// Encodes Flashbots MEV-Share `mev_sendBundle` JSON-RPC 2.0 payload with optional
/// `privacy.builders` routing targets and multi-block `target_block_span` (clamped `1..=3`),
/// setting `inclusion.maxBlock = target_block + clamped_span - 1` (`R1-P0-2`).
///
/// Flashbots MEV-Share v0.1 (`mev_sendBundle`) requires strictly ONE unique non-zero 32-byte
/// `{"hash": ...}` entry in `params[0].body` alongside the signed backrun
/// `{"tx": ..., "canRevert": false}`. Identical duplicate hashes are deduplicated
/// case-insensitively; empty, zero, malformed, or multiple distinct hashes fail closed with
/// `Err(...)` to prevent `-32000 invalid bundle body` rejections.
pub fn encode_mev_share_send_bundle_json_rpc_with_privacy_and_span(
    victim_hashes: &[String],
    signed_backrun_raw_tx: &str,
    target_block: u64,
    target_block_span: u64,
    builders: Option<&[String]>,
) -> Result<String, String> {
    let clamped_span = clamp_ofa_target_block_span(target_block_span);
    let max_block = target_block.saturating_add(clamped_span - 1);
    if target_block == 0 || max_block > MAX_SAFE_INTEGER_U64 {
        return Err("MEV-Share target block must be a positive safe integer".to_string());
    }
    let mut deduped_hashes: Vec<String> = Vec::with_capacity(victim_hashes.len());
    for raw in victim_hashes {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(
                "mev_share_invalid_victim_hash: MEV-Share victim hash must be non-empty"
                    .to_string(),
            );
        }
        let normalized = trimmed.to_ascii_lowercase();
        if !is_hash32_prefixed(&normalized) || is_zero_hash32_lower(&normalized) {
            return Err(format!(
                "mev_share_invalid_victim_hash: MEV-Share victim hash must be a non-zero 32-byte 0x-prefixed hex hash, got '{trimmed}'"
            ));
        }
        if !deduped_hashes.contains(&normalized) {
            deduped_hashes.push(normalized);
        }
    }
    let unique_count = deduped_hashes.len();
    let mut deduped_iter = deduped_hashes.into_iter();
    let (Some(single_hash), None) = (deduped_iter.next(), deduped_iter.next()) else {
        return Err(format!(
            "mev_share_invalid_victim_hash_count: MEV-Share mev_sendBundle requires exactly 1 unique victim hash, got {unique_count}"
        ));
    };
    let privacy = match builders {
        None => None,
        Some(list) => {
            if list.is_empty() {
                return Err(
                    "MEV-Share privacy.builders must be non-empty when specified".to_string(),
                );
            }
            if list.iter().any(|b| b.trim().is_empty()) {
                return Err("MEV-Share privacy.builders entries must be non-empty".to_string());
            }
            Some(MevSharePrivacy { builders: list })
        }
    };
    let block_hex = format!("0x{target_block:x}");
    let max_block_hex = format!("0x{max_block:x}");
    let body = vec![
        MevShareBodyItem::Hash { hash: single_hash },
        MevShareBodyItem::Tx {
            tx: signed_backrun_raw_tx,
            can_revert: false,
        },
    ];
    let param = MevShareBundleParam {
        version: "v0.1",
        inclusion: MevShareInclusion {
            block: &block_hex,
            max_block: &max_block_hex,
        },
        body,
        privacy,
    };
    let req = JsonRpcRequest {
        jsonrpc: "2.0",
        id: 1,
        method: "mev_sendBundle",
        params: [param],
        _marker: std::marker::PhantomData,
    };
    serde_json::to_string(&req).map_err(|e| format!("serialize mev_sendBundle: {e}"))
}

/// Encodes MEV-Blocker `eth_sendBundle` JSON-RPC 2.0 payload byte-exact vs `mev-blocker-source.ts`.
pub fn encode_mev_blocker_send_bundle_json_rpc(
    id: u64,
    txs: &[String],
    target_block: u64,
    replacement_uuid: Option<&str>,
) -> Result<String, String> {
    if target_block == 0 || target_block > MAX_SAFE_INTEGER_U64 {
        return Err(format!(
            "MEV Blocker eth_sendBundle requires explicit positive blockNumber, got {target_block}"
        ));
    }
    let block_hex = format!("0x{target_block:x}");
    let param = EthSendBundleParam {
        txs,
        block_number: &block_hex,
        replacement_uuid: replacement_uuid.filter(|s| !s.is_empty()),
        replacement_seq_number: None,
        reverting_tx_hashes: None,
    };
    let req = JsonRpcRequest {
        jsonrpc: "2.0",
        id,
        method: "eth_sendBundle",
        params: [param],
        _marker: std::marker::PhantomData,
    };
    serde_json::to_string(&req).map_err(|e| format!("serialize mev-blocker eth_sendBundle: {e}"))
}

/// Encodes MEV-Blocker private RPC `eth_sendRawTransaction` JSON-RPC 2.0 payload.
pub fn encode_mev_blocker_send_raw_tx_json_rpc(
    id: u64,
    signed_raw_tx: &str,
) -> Result<String, String> {
    let req = JsonRpcRequest {
        jsonrpc: "2.0",
        id,
        method: "eth_sendRawTransaction",
        params: [signed_raw_tx],
        _marker: std::marker::PhantomData,
    };
    serde_json::to_string(&req).map_err(|e| format!("serialize eth_sendRawTransaction: {e}"))
}

/// Encodes SERVO 2.0 `eth_sendBundle` JSON-RPC 2.0 payload byte-exact vs `servo-source.ts`.
pub fn encode_servo_send_bundle_json_rpc(
    id: u64,
    victim_hashes: &[String],
    signed_backrun_raw_tx: &str,
    target_block: u64,
    replacement_uuid: Option<&str>,
) -> Result<String, String> {
    if target_block == 0 || target_block > MAX_SAFE_INTEGER_U64 {
        return Err(format!(
            "SERVO eth_sendBundle requires explicit positive blockNumber, got {target_block}"
        ));
    }
    let mut txs = Vec::with_capacity(victim_hashes.len() + 1);
    txs.extend(victim_hashes.iter().cloned());
    txs.push(signed_backrun_raw_tx.to_string());
    let block_hex = format!("0x{target_block:x}");
    let param = EthSendBundleParam {
        txs: &txs,
        block_number: &block_hex,
        replacement_uuid: replacement_uuid.filter(|s| !s.is_empty()),
        replacement_seq_number: None,
        reverting_tx_hashes: None,
    };
    let req = JsonRpcRequest {
        jsonrpc: "2.0",
        id,
        method: "eth_sendBundle",
        params: [param],
        _marker: std::marker::PhantomData,
    };
    serde_json::to_string(&req).map_err(|e| format!("serialize servo eth_sendBundle: {e}"))
}

/// Encodes atomic 1-tx State-Stream `eth_sendBundle` (strictly forbidding `revertingTxHashes`).
pub fn build_safe_state_stream_bundle_json_rpc(
    signed_arb_raw_tx: &str,
    target_block: u64,
    replacement_uuid: Option<&str>,
) -> Result<String, String> {
    build_safe_state_stream_bundle_json_rpc_with_seq(
        signed_arb_raw_tx,
        target_block,
        replacement_uuid,
        None,
    )
}

/// Encodes atomic 1-tx State-Stream `eth_sendBundle` (strictly forbidding `revertingTxHashes`)
/// with optional monotonic `replacementSeqNumber` when `replacement_uuid` is present.
pub fn build_safe_state_stream_bundle_json_rpc_with_seq(
    signed_arb_raw_tx: &str,
    target_block: u64,
    replacement_uuid: Option<&str>,
    replacement_seq_number: Option<u64>,
) -> Result<String, String> {
    if !is_raw_tx_hex(signed_arb_raw_tx) {
        return Err("state-stream bundle requires signedArbRawTx".to_string());
    }
    if target_block == 0 || target_block > MAX_SAFE_INTEGER_U64 {
        return Err(format!(
            "state-stream bundle requires positive targetBlock, got {target_block}"
        ));
    }
    if (signed_arb_raw_tx.len() & 1) != 0 {
        return Err("invalid BytesLike value".to_string());
    }
    let txs = [signed_arb_raw_tx.to_string()];
    let block_hex = format!("0x{target_block:x}");
    let effective_uuid = replacement_uuid.filter(|s| !s.is_empty());
    let effective_seq = if effective_uuid.is_some() {
        replacement_seq_number
    } else {
        None
    };
    let param = EthSendBundleParam {
        txs: &txs,
        block_number: &block_hex,
        replacement_uuid: effective_uuid,
        replacement_seq_number: effective_seq,
        reverting_tx_hashes: None,
    };
    let req = JsonRpcRequest {
        jsonrpc: "2.0",
        id: 1,
        method: "eth_sendBundle",
        params: [param],
        _marker: std::marker::PhantomData,
    };
    serde_json::to_string(&req).map_err(|e| format!("serialize state-stream eth_sendBundle: {e}"))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReceiptStatusKind {
    RpcAcknowledged,
    RpcRejected,
    Unconfirmed,
}

/// High-level post-send ambiguity classification (`P1-05`) separating definite pre-send /
/// HTTP 4xx / JSON-RPC rejection from post-send unknown outcomes that MUST preserve
/// `RemoteOrderUnknown` / active order / nonce / followup state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HttpResponseAmbiguityKind {
    Accepted,
    DefiniteRejection,
    PostSendUnknown,
}

/// Classifies an HTTP response `(status_code, receipt_status)` into `Accepted`,
/// `DefiniteRejection`, or `PostSendUnknown` (`P1-05`).
///
/// - `RpcAcknowledged` -> `Accepted`
/// - `RpcRejected` (explicit JSON-RPC error object) -> `DefiniteRejection`
/// - HTTP 4xx (except `408 Request Timeout`) -> `DefiniteRejection`
/// - HTTP `408`, HTTP `5xx` (`500..=599`), or `2xx`/`3xx` with `Unconfirmed` malformed/truncated
///   body -> `PostSendUnknown`!
pub const fn classify_http_response_ambiguity(
    status_code: u16,
    receipt_status: ReceiptStatusKind,
) -> HttpResponseAmbiguityKind {
    match receipt_status {
        ReceiptStatusKind::RpcAcknowledged => HttpResponseAmbiguityKind::Accepted,
        ReceiptStatusKind::RpcRejected => HttpResponseAmbiguityKind::DefiniteRejection,
        ReceiptStatusKind::Unconfirmed => {
            if status_code >= 400 && status_code <= 499 && status_code != 408 {
                HttpResponseAmbiguityKind::DefiniteRejection
            } else {
                HttpResponseAmbiguityKind::PostSendUnknown
            }
        }
    }
}

impl ReceiptStatusKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::RpcAcknowledged => "rpc_acknowledged",
            Self::RpcRejected => "rpc_rejected",
            Self::Unconfirmed => "unconfirmed",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubmissionReceiptClassification {
    pub accepted: bool,
    pub receipt_status: ReceiptStatusKind,
    pub bundle_hash: Option<String>,
    pub error: Option<String>,
}

impl SubmissionReceiptClassification {
    fn unconfirmed(reason: impl Into<String>) -> Self {
        Self {
            accepted: false,
            receipt_status: ReceiptStatusKind::Unconfirmed,
            bundle_hash: None,
            error: Some(reason.into()),
        }
    }
}

#[derive(Debug, Default)]
enum RpcIdField {
    #[default]
    Missing,
    Null,
    SafeInt(i64),
    Other,
}

#[derive(Debug, Default)]
enum RpcVersionField {
    #[default]
    Missing,
    V2,
    Other,
}

#[derive(Debug, Default)]
enum RpcErrorField {
    #[default]
    MissingOrNull,
    Object {
        code: Option<i64>,
        message: Option<String>,
        raw_json: String,
    },
    NonObject(String),
}

#[derive(Debug, Default)]
enum RpcResultField {
    #[default]
    MissingOrNull,
    Str(String),
    Object {
        is_empty: bool,
        has_non_null_bundle_hash: bool,
        bundle_hash_str: Option<String>,
    },
    Other,
}

#[derive(Debug, Default)]
struct ParsedRpcEnvelope {
    id: RpcIdField,
    jsonrpc: RpcVersionField,
    error: RpcErrorField,
    result: RpcResultField,
}

impl<'de> Deserialize<'de> for RpcIdField {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = RpcIdField;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("JSON-RPC id")
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(RpcIdField::Null)
            }
            fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E> {
                let lim = MAX_SAFE_INTEGER_U64 as i64;
                Ok(if ((-lim)..=lim).contains(&v) {
                    RpcIdField::SafeInt(v)
                } else {
                    RpcIdField::Other
                })
            }
            fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E> {
                Ok(if v <= MAX_SAFE_INTEGER_U64 {
                    RpcIdField::SafeInt(v as i64)
                } else {
                    RpcIdField::Other
                })
            }
            fn visit_f64<E>(self, v: f64) -> Result<Self::Value, E> {
                let lim = MAX_SAFE_INTEGER_U64 as f64;
                if v.is_finite() && v.fract() == 0.0 && (-lim..=lim).contains(&v) {
                    Ok(RpcIdField::SafeInt(v as i64))
                } else {
                    Ok(RpcIdField::Other)
                }
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(RpcIdField::Other)
            }
            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(RpcIdField::Other)
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<de::IgnoredAny>()?.is_some() {}
                Ok(RpcIdField::Other)
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map
                    .next_entry::<de::IgnoredAny, de::IgnoredAny>()?
                    .is_some()
                {}
                Ok(RpcIdField::Other)
            }
        }
        deserializer.deserialize_any(V)
    }
}

impl<'de> Deserialize<'de> for RpcVersionField {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = RpcVersionField;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("JSON-RPC version")
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(if v == "2.0" {
                    RpcVersionField::V2
                } else {
                    RpcVersionField::Other
                })
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(RpcVersionField::Other)
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(RpcVersionField::Other)
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(RpcVersionField::Other)
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(RpcVersionField::Other)
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(RpcVersionField::Other)
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<de::IgnoredAny>()?.is_some() {}
                Ok(RpcVersionField::Other)
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map
                    .next_entry::<de::IgnoredAny, de::IgnoredAny>()?
                    .is_some()
                {}
                Ok(RpcVersionField::Other)
            }
        }
        deserializer.deserialize_any(V)
    }
}

struct OptStringSeed;
impl<'de> DeserializeSeed<'de> for OptStringSeed {
    type Value = (bool, Option<String>);
    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = (bool, Option<String>);
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("any JSON value")
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok((false, None))
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok((true, Some(v.to_string())))
            }
            fn visit_string<E>(self, v: String) -> Result<Self::Value, E> {
                Ok((true, Some(v)))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok((true, None))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok((true, None))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok((true, None))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok((true, None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<de::IgnoredAny>()?.is_some() {}
                Ok((true, None))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map
                    .next_entry::<de::IgnoredAny, de::IgnoredAny>()?
                    .is_some()
                {}
                Ok((true, None))
            }
        }
        deserializer.deserialize_any(V)
    }
}

impl<'de> Deserialize<'de> for RpcResultField {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = RpcResultField;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("JSON-RPC result")
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(RpcResultField::MissingOrNull)
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(RpcResultField::Str(v.to_string()))
            }
            fn visit_string<E>(self, v: String) -> Result<Self::Value, E> {
                Ok(RpcResultField::Str(v))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(RpcResultField::Other)
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(RpcResultField::Other)
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(RpcResultField::Other)
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(RpcResultField::Other)
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<de::IgnoredAny>()?.is_some() {}
                Ok(RpcResultField::Other)
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut is_empty = true;
                let mut has_non_null_bundle_hash = false;
                let mut bundle_hash_str = None;
                while let Some(k) = map.next_key::<String>()? {
                    is_empty = false;
                    if k == "bundleHash" {
                        let (non_null, s) = map.next_value_seed(OptStringSeed)?;
                        has_non_null_bundle_hash = non_null;
                        bundle_hash_str = s;
                    } else {
                        let _: de::IgnoredAny = map.next_value()?;
                    }
                }
                Ok(RpcResultField::Object {
                    is_empty,
                    has_non_null_bundle_hash,
                    bundle_hash_str,
                })
            }
        }
        deserializer.deserialize_any(V)
    }
}

/// Captures a compact JS-compatible JSON string for any raw JSON value (for fallback `JSON.stringify(rpc.error)`).
#[derive(Debug)]
enum CompactJson {
    Null,
    Bool(bool),
    Int(i64),
    Uint(u64),
    Float(f64),
    Str(String),
    Array(Vec<CompactJson>),
    Object(Vec<(String, CompactJson)>),
}

impl Serialize for CompactJson {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::{SerializeMap, SerializeSeq};
        match self {
            Self::Null => serializer.serialize_unit(),
            Self::Bool(b) => serializer.serialize_bool(*b),
            Self::Int(n) => serializer.serialize_i64(*n),
            Self::Uint(n) => serializer.serialize_u64(*n),
            Self::Float(n) => {
                if n.fract() == 0.0 && *n >= (i64::MIN as f64) && *n <= (i64::MAX as f64) {
                    serializer.serialize_i64(*n as i64)
                } else {
                    serializer.serialize_f64(*n)
                }
            }
            Self::Str(s) => serializer.serialize_str(s),
            Self::Array(items) => {
                let mut seq = serializer.serialize_seq(Some(items.len()))?;
                for item in items {
                    seq.serialize_element(item)?;
                }
                seq.end()
            }
            Self::Object(entries) => {
                let mut map = serializer.serialize_map(Some(entries.len()))?;
                for (k, v) in entries {
                    map.serialize_entry(k, v)?;
                }
                map.end()
            }
        }
    }
}

impl<'de> Deserialize<'de> for CompactJson {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = CompactJson;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("JSON value")
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(CompactJson::Null)
            }
            fn visit_bool<E>(self, v: bool) -> Result<Self::Value, E> {
                Ok(CompactJson::Bool(v))
            }
            fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E> {
                Ok(CompactJson::Int(v))
            }
            fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E> {
                Ok(CompactJson::Uint(v))
            }
            fn visit_f64<E>(self, v: f64) -> Result<Self::Value, E> {
                Ok(CompactJson::Float(v))
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(CompactJson::Str(v.to_string()))
            }
            fn visit_string<E>(self, v: String) -> Result<Self::Value, E> {
                Ok(CompactJson::Str(v))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut out = Vec::new();
                while let Some(v) = seq.next_element()? {
                    out.push(v);
                }
                Ok(CompactJson::Array(out))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut entries: Vec<(String, CompactJson)> = Vec::new();
                while let Some((k, v)) = map.next_entry::<String, CompactJson>()? {
                    if let Some(slot) = entries.iter_mut().find(|(ek, _)| ek == &k) {
                        slot.1 = v;
                    } else {
                        entries.push((k, v));
                    }
                }
                Ok(CompactJson::Object(entries))
            }
        }
        deserializer.deserialize_any(V)
    }
}

impl<'de> Deserialize<'de> for RpcErrorField {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let cj = CompactJson::deserialize(deserializer)?;
        match cj {
            CompactJson::Null => Ok(RpcErrorField::MissingOrNull),
            CompactJson::Object(ref entries) => {
                let mut code = None;
                let mut message = None;
                for (k, v) in entries {
                    if k == "code" {
                        code = match v {
                            CompactJson::Int(n) => {
                                let lim = MAX_SAFE_INTEGER_U64 as i64;
                                ((-lim)..=lim).contains(n).then_some(*n)
                            }
                            CompactJson::Uint(n) => {
                                (*n <= MAX_SAFE_INTEGER_U64).then_some(*n as i64)
                            }
                            CompactJson::Float(n) => {
                                let lim = MAX_SAFE_INTEGER_U64 as f64;
                                (n.is_finite() && n.fract() == 0.0 && (-lim..=lim).contains(n))
                                    .then_some(*n as i64)
                            }
                            _ => None,
                        };
                    } else if k == "message" {
                        message = match v {
                            CompactJson::Str(s) => Some(s.clone()),
                            _ => None,
                        };
                    }
                }
                let raw_json = serde_json::to_string(&cj).unwrap_or_default();
                Ok(RpcErrorField::Object {
                    code,
                    message,
                    raw_json,
                })
            }
            other => Ok(RpcErrorField::NonObject(
                serde_json::to_string(&other).unwrap_or_default(),
            )),
        }
    }
}

impl<'de> Deserialize<'de> for ParsedRpcEnvelope {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = ParsedRpcEnvelope;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("JSON-RPC object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut env = ParsedRpcEnvelope::default();
                while let Some(k) = map.next_key::<String>()? {
                    match k.as_str() {
                        "id" => env.id = map.next_value()?,
                        "jsonrpc" => env.jsonrpc = map.next_value()?,
                        "error" => env.error = map.next_value()?,
                        "result" => env.result = map.next_value()?,
                        _ => {
                            let _: de::IgnoredAny = map.next_value()?;
                        }
                    }
                }
                Ok(env)
            }
        }
        deserializer.deserialize_map(V)
    }
}

/// Classifies Titan or standard JSON-RPC 2.0 bundle receipts 1:1 with `builder-observations.ts`.
pub fn classify_submission_receipt(
    is_titan: bool,
    ok: bool,
    status: u16,
    body: &str,
    expected_id: i64,
) -> SubmissionReceiptClassification {
    let parsed: ParsedRpcEnvelope = match serde_json::from_str(body) {
        Ok(env) => env,
        Err(_) => {
            return if !ok {
                SubmissionReceiptClassification::unconfirmed(
                    format_http_error_with_body_snippet(status, body),
                )
            } else {
                SubmissionReceiptClassification::unconfirmed("malformed_response")
            };
        }
    };

    if is_titan {
        let id_ok = matches!(parsed.id, RpcIdField::SafeInt(v) if v == expected_id);
        if !id_ok {
            return SubmissionReceiptClassification::unconfirmed("response_id_mismatch");
        }
        if matches!(parsed.jsonrpc, RpcVersionField::Other) {
            return SubmissionReceiptClassification::unconfirmed("invalid_rpc_version");
        }
        match parsed.error {
            RpcErrorField::MissingOrNull => {}
            RpcErrorField::NonObject(_) => {
                return SubmissionReceiptClassification::unconfirmed("invalid_rpc_error");
            }
            RpcErrorField::Object { code, message, .. } => {
                if !matches!(parsed.result, RpcResultField::MissingOrNull) {
                    return SubmissionReceiptClassification::unconfirmed("invalid_rpc_error");
                }
                let Some(msg) = message.filter(|m| !m.is_empty()) else {
                    return SubmissionReceiptClassification::unconfirmed("invalid_rpc_error");
                };
                if code.is_none() {
                    return SubmissionReceiptClassification::unconfirmed("invalid_rpc_error");
                }
                return SubmissionReceiptClassification {
                    accepted: false,
                    receipt_status: ReceiptStatusKind::RpcRejected,
                    bundle_hash: None,
                    error: Some(msg),
                };
            }
        }
        if !ok {
            return SubmissionReceiptClassification::unconfirmed(
                format_http_error_with_body_snippet(status, body),
            );
        }
        return match parsed.result {
            RpcResultField::Object {
                bundle_hash_str: Some(hash),
                ..
            } if is_hash32_prefixed(&hash) => SubmissionReceiptClassification {
                accepted: true,
                receipt_status: ReceiptStatusKind::RpcAcknowledged,
                bundle_hash: Some(hash),
                error: None,
            },
            _ => SubmissionReceiptClassification::unconfirmed("missing_or_invalid_bundle_hash"),
        };
    }

    // Standard JSON-RPC 2.0 classification
    if matches!(parsed.jsonrpc, RpcVersionField::Other) {
        return SubmissionReceiptClassification::unconfirmed("invalid_rpc_version");
    }
    match parsed.error {
        RpcErrorField::MissingOrNull => {}
        RpcErrorField::Object {
            message, raw_json, ..
        } => {
            if !matches!(parsed.result, RpcResultField::MissingOrNull) {
                return SubmissionReceiptClassification::unconfirmed(
                    "conflicting_rpc_result_and_error",
                );
            }
            let id_mismatch = match parsed.id {
                RpcIdField::Missing | RpcIdField::Null => false,
                RpcIdField::SafeInt(v) => v != expected_id,
                RpcIdField::Other => true,
            };
            if id_mismatch {
                return SubmissionReceiptClassification::unconfirmed("response_id_mismatch");
            }
            let err_msg = message
                .filter(|m| !trim_js(m).is_empty())
                .unwrap_or(raw_json);
            return SubmissionReceiptClassification {
                accepted: false,
                receipt_status: if ok {
                    ReceiptStatusKind::RpcRejected
                } else {
                    ReceiptStatusKind::Unconfirmed
                },
                bundle_hash: None,
                error: Some(err_msg),
            };
        }
        RpcErrorField::NonObject(raw_json) => {
            if !matches!(parsed.result, RpcResultField::MissingOrNull) {
                return SubmissionReceiptClassification::unconfirmed(
                    "conflicting_rpc_result_and_error",
                );
            }
            let id_mismatch = match parsed.id {
                RpcIdField::Missing | RpcIdField::Null => false,
                RpcIdField::SafeInt(v) => v != expected_id,
                RpcIdField::Other => true,
            };
            if id_mismatch {
                return SubmissionReceiptClassification::unconfirmed("response_id_mismatch");
            }
            return SubmissionReceiptClassification {
                accepted: false,
                receipt_status: if ok {
                    ReceiptStatusKind::RpcRejected
                } else {
                    ReceiptStatusKind::Unconfirmed
                },
                bundle_hash: None,
                error: Some(raw_json),
            };
        }
    }
    if !ok {
        return SubmissionReceiptClassification::unconfirmed(format_http_error_with_body_snippet(
            status, body,
        ));
    }
    if !matches!(parsed.id, RpcIdField::SafeInt(v) if v == expected_id) {
        return SubmissionReceiptClassification::unconfirmed("response_id_mismatch");
    }
    match parsed.result {
        RpcResultField::MissingOrNull => {
            SubmissionReceiptClassification::unconfirmed("missing_rpc_result")
        }
        RpcResultField::Str(s) => {
            let trimmed = trim_js(&s);
            if trimmed.is_empty() {
                return SubmissionReceiptClassification::unconfirmed("empty_rpc_result");
            }
            if trimmed.starts_with("0x") && !is_hash32_prefixed(trimmed) {
                return SubmissionReceiptClassification::unconfirmed("invalid_bundle_hash");
            }
            SubmissionReceiptClassification {
                accepted: true,
                receipt_status: ReceiptStatusKind::RpcAcknowledged,
                bundle_hash: is_hash32_prefixed(trimmed).then(|| trimmed.to_string()),
                error: None,
            }
        }
        RpcResultField::Object {
            is_empty,
            has_non_null_bundle_hash,
            bundle_hash_str,
        } => {
            if is_empty {
                return SubmissionReceiptClassification::unconfirmed("empty_rpc_result");
            }
            if has_non_null_bundle_hash {
                let Some(bh) = bundle_hash_str.filter(|h| is_hash32_maybe_prefixed(h)) else {
                    return SubmissionReceiptClassification::unconfirmed("invalid_bundle_hash");
                };
                let normalized = if bh.starts_with("0x") || bh.starts_with("0X") {
                    bh
                } else {
                    format!("0x{bh}")
                };
                return SubmissionReceiptClassification {
                    accepted: true,
                    receipt_status: ReceiptStatusKind::RpcAcknowledged,
                    bundle_hash: Some(normalized),
                    error: None,
                };
            }
            SubmissionReceiptClassification {
                accepted: true,
                receipt_status: ReceiptStatusKind::RpcAcknowledged,
                bundle_hash: None,
                error: None,
            }
        }
        RpcResultField::Other => SubmissionReceiptClassification::unconfirmed("invalid_rpc_result"),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrivateChannelEndpointKind {
    MevShare,
    MevBlocker,
    Servo,
}

/// Physical endpoint domain allowlist guard matching `mev-share-channel.ts`, `mev-blocker-source.ts`,
/// and `servo-source.ts`.
pub fn assert_channel_endpoint_allowed(
    channel: PrivateChannelEndpointKind,
    endpoint_url: &str,
    allow_localhost_for_tests: bool,
) -> Result<String, String> {
    let parsed = reqwest::Url::parse(endpoint_url).map_err(|_| match channel {
        PrivateChannelEndpointKind::MevShare => "Invalid MEV-Share Relay endpoint URL".to_string(),
        PrivateChannelEndpointKind::MevBlocker => "Invalid MEV Blocker endpoint URL".to_string(),
        PrivateChannelEndpointKind::Servo => "Invalid SERVO endpoint URL".to_string(),
    })?;
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    let scheme = parsed.scheme();
    let protocol = format!("{scheme}:");
    let is_local = host == "127.0.0.1" || host == "localhost" || host == "::1";
    let (protocol_ok, host_ok, label) = match channel {
        PrivateChannelEndpointKind::MevShare => {
            let p_ok = protocol == "https:"
                || (allow_localhost_for_tests
                    && (protocol == "http:" || protocol == "https:")
                    && is_local);
            let h_ok = matches!(host.as_str(), "relay.flashbots.net" | "rpc.buildernet.org")
                || (allow_localhost_for_tests && is_local);
            (
                p_ok,
                h_ok,
                "MEV-Share Relay isolation violation: refused non-Flashbots endpoint",
            )
        }
        PrivateChannelEndpointKind::MevBlocker => {
            let p_ok = protocol == "wss:"
                || protocol == "https:"
                || (allow_localhost_for_tests
                    && (protocol == "ws:" || protocol == "http:")
                    && is_local);
            let h_ok = matches!(
                host.as_str(),
                "searchers.mevblocker.io" | "rpc.mevblocker.io"
            ) || (allow_localhost_for_tests && is_local);
            (
                p_ok,
                h_ok,
                "MEV Blocker isolation violation: refused non-MEV-Blocker endpoint",
            )
        }
        PrivateChannelEndpointKind::Servo => {
            let p_ok = protocol == "wss:"
                || protocol == "https:"
                || (allow_localhost_for_tests
                    && (protocol == "ws:" || protocol == "http:")
                    && is_local);
            let h_ok =
                host == "ethereum-rpc.servo.auction" || (allow_localhost_for_tests && is_local);
            (
                p_ok,
                h_ok,
                "SERVO isolation violation: refused non-SERVO endpoint",
            )
        }
    };
    if !protocol_ok || !host_ok {
        return Err(format!("{label} host={host} protocol={protocol}"));
    }
    Ok(format!("{protocol}//{host}"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Eip1559SignedTxAndHeader {
    pub signed_tx_hex: String,
    pub tx_hash_hex: String,
    pub flashbots_header_value: String,
}

fn parse_secret_key_safe(private_key_hex: &str) -> Result<SecretKey, String> {
    let trimmed = private_key_hex.trim();
    let body = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    if body.len() != 64 {
        return Err("privateKeyHex must be 32 bytes (64 hex chars)".to_string());
    }
    let mut sk_bytes = [0u8; 32];
    if let Err(e) = hex::decode_to_slice(body, &mut sk_bytes) {
        zeroize_safe(&mut sk_bytes);
        return Err(format!("invalid privateKeyHex: {e}"));
    }
    let sk_res = SecretKey::from_byte_array(sk_bytes);
    zeroize_safe(&mut sk_bytes);
    sk_res.map_err(|e| format!("invalid secp256k1 secret key: {e}"))
}

/// Derives the Ethereum address corresponding to a 32-byte secp256k1 private key hex string.
pub fn derive_signer_address(private_key_hex: &str) -> Result<Address, String> {
    let mut sk = parse_secret_key_safe(private_key_hex)?;
    let pk = PublicKey::from_secret_key(secp_ctx(), &sk);
    sk.non_secure_erase();
    let uncompressed = pk.serialize_uncompressed();
    let digest = keccak256(&uncompressed[1..]);
    Ok(Address::from_slice(&digest[12..]))
}

#[inline]
fn encode_u256_canonical(val: &U256, out: &mut Vec<u8>) {
    if val.is_zero() {
        [0u8; 0].as_slice().encode(out);
        return;
    }
    let be = val.to_be_bytes::<32>();
    let first_nz = be.iter().position(|&b| b != 0).unwrap_or(32);
    be[first_nz..].encode(out);
}

#[inline]
fn encode_be32_trimmed(bytes: &[u8; 32], out: &mut Vec<u8>) {
    let first_nz = bytes.iter().position(|&b| b != 0).unwrap_or(32);
    bytes[first_nz..].encode(out);
}

/// Signs an EIP-1559 (type 2) transaction + Flashbots `X-Flashbots-Signature` (`<checksumAddress>:<sig>`)
/// with `#![forbid(unsafe_code)]`, byte-exact against `ethers` v6.
#[expect(
    clippy::too_many_arguments,
    reason = "explicit typed EIP-1559 transaction fields"
)]
pub fn sign_eip1559_and_flashbots_header(
    private_key_hex: &str,
    chain_id: u64,
    nonce: u64,
    max_priority_fee_per_gas: U256,
    max_fee_per_gas: U256,
    gas_limit: u64,
    to: Address,
    value: U256,
    data: &[u8],
    rpc_body_utf8: &str,
) -> Result<Eip1559SignedTxAndHeader, String> {
    let mut sk = parse_secret_key_safe(private_key_hex)?;
    let pk = PublicKey::from_secret_key(secp_ctx(), &sk);
    let uncompressed = pk.serialize_uncompressed();
    let addr_digest = keccak256(&uncompressed[1..]);
    let signer_addr = Address::from_slice(&addr_digest[12..]);

    let mut fields = Vec::with_capacity(128 + data.len());
    encode_u256_canonical(&U256::from(chain_id), &mut fields);
    encode_u256_canonical(&U256::from(nonce), &mut fields);
    encode_u256_canonical(&max_priority_fee_per_gas, &mut fields);
    encode_u256_canonical(&max_fee_per_gas, &mut fields);
    encode_u256_canonical(&U256::from(gas_limit), &mut fields);
    to.as_slice().encode(&mut fields);
    encode_u256_canonical(&value, &mut fields);
    data.encode(&mut fields);
    Header {
        list: true,
        payload_length: 0,
    }
    .encode(&mut fields);

    let mut unsigned = Vec::with_capacity(1 + 5 + fields.len());
    unsigned.push(0x02u8);
    Header {
        list: true,
        payload_length: fields.len(),
    }
    .encode(&mut unsigned);
    unsigned.extend_from_slice(&fields);

    let sighash = keccak256(&unsigned);
    let tx_sig = secp_ctx().sign_ecdsa_recoverable(Message::from_digest(sighash.0), &sk);
    let (recid, compact) = tx_sig.serialize_compact();
    let y_parity_i32: i32 = recid.into();
    if y_parity_i32 != 0 && y_parity_i32 != 1 {
        sk.non_secure_erase();
        return Err(format!("unexpected recovery id {y_parity_i32}"));
    }
    let mut r_bytes = [0u8; 32];
    let mut s_bytes = [0u8; 32];
    r_bytes.copy_from_slice(&compact[0..32]);
    s_bytes.copy_from_slice(&compact[32..64]);
    let s_val = U256::from_be_bytes(s_bytes);
    if s_val.is_zero() || s_val > SECP256K1_HALF_ORDER {
        sk.non_secure_erase();
        return Err("non-canonical high-S ECDSA signature".to_string());
    }
    (y_parity_i32 as u8).encode(&mut fields);
    encode_be32_trimmed(&r_bytes, &mut fields);
    encode_be32_trimmed(&s_bytes, &mut fields);

    let mut signed_tx = Vec::with_capacity(1 + 5 + fields.len());
    signed_tx.push(0x02u8);
    Header {
        list: true,
        payload_length: fields.len(),
    }
    .encode(&mut signed_tx);
    signed_tx.extend_from_slice(&fields);
    let tx_hash: B256 = keccak256(&signed_tx);

    // Flashbots EIP-191 auth header: `<EIP55Address>:<65-byte sig over "\x19Ethereum Signed Message:\n66" + ethers.id(body)>`
    let body_hash = keccak256(rpc_body_utf8.as_bytes());
    let mut body_hash_hex = [0u8; 66];
    body_hash_hex[0] = b'0';
    body_hash_hex[1] = b'x';
    hex::encode_to_slice(body_hash.as_slice(), &mut body_hash_hex[2..])
        .map_err(|e| format!("hex encode body hash: {e}"))?;
    let mut prefixed = [0u8; 28 + 66];
    prefixed[..28].copy_from_slice(EIP191_PREFIX_66);
    prefixed[28..].copy_from_slice(&body_hash_hex);
    let msg_digest = keccak256(prefixed);
    let hdr_sig = secp_ctx().sign_ecdsa_recoverable(Message::from_digest(msg_digest.0), &sk);
    sk.non_secure_erase();

    let (hdr_recid, hdr_compact) = hdr_sig.serialize_compact();
    let hdr_recid_i32: i32 = hdr_recid.into();
    if hdr_recid_i32 != 0 && hdr_recid_i32 != 1 {
        return Err(format!("unexpected header recovery id {hdr_recid_i32}"));
    }
    let mut out65 = [0u8; 65];
    out65[0..64].copy_from_slice(&hdr_compact);
    out65[64] = 27u8 + (hdr_recid_i32 as u8);

    Ok(Eip1559SignedTxAndHeader {
        signed_tx_hex: format!("0x{}", hex::encode(&signed_tx)),
        tx_hash_hex: format!("{tx_hash:#x}"),
        flashbots_header_value: format!(
            "{}:0x{}",
            signer_addr.to_checksum(None),
            hex::encode(out65)
        ),
    })
}

/// Parses an address string strictly (0x + 40 hex chars).
pub fn parse_address_hex(raw: &str) -> Result<Address, String> {
    Address::from_str(raw.trim()).map_err(|e| format!("invalid address '{raw}': {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn c13_titan_wire_bundle_emits_monotonic_replacement_seq_number() {
        let raw_tx = "0x02f8700181e2843b9aca008504a817c800830493e09411111111111111111111111111111111111111118084deadbeefc080a01111111111111111111111111111111111111111111111111111111111111111a02222222222222222222222222222222222222222222222222222222222222222";
        let target_block = 26_733_421u64;
        let wire_uuid =
            encode_builder_wire_replacement_uuid("state-stream:titan-eu:26733421", "state-stream");

        // 1. Backward-compatible encoders (seq = None) MUST omit `replacementSeqNumber`.
        let legacy_ss = build_safe_state_stream_bundle_json_rpc(raw_tx, target_block, Some(&wire_uuid))
            .expect("legacy state-stream json");
        assert!(
            !legacy_ss.contains("replacementSeqNumber"),
            "None seq must omit replacementSeqNumber: {legacy_ss}"
        );
        assert!(legacy_ss.contains(&format!(r#""replacementUuid":"{wire_uuid}""#)));

        let txs = vec![raw_tx.to_string()];
        let block_hex = format!("0x{target_block:x}");
        let legacy_builder = shape_builder_bundle_json_rpc(
            &txs,
            &block_hex,
            Some(&wire_uuid),
            None,
            true,
            true,
        )
        .expect("legacy builder json")
        .expect("some payload");
        assert!(
            !legacy_builder.contains("replacementSeqNumber"),
            "legacy shape_builder_bundle_json_rpc must omit replacementSeqNumber: {legacy_builder}"
        );

        // 2. Monotonic replacementSeqNumber on Titan State-Stream atomic bundles (1 < 2 < 3).
        let mut prev_seq = 0u64;
        for seq in [1u64, 2, 3] {
            let body = build_safe_state_stream_bundle_json_rpc_with_seq(
                raw_tx,
                target_block,
                Some(&wire_uuid),
                Some(seq),
            )
            .expect("state-stream json with seq");
            let parsed: serde_json::Value =
                serde_json::from_str(&body).expect("valid JSON-RPC payload");
            let param = &parsed["params"][0];
            assert_eq!(param["replacementUuid"].as_str(), Some(wire_uuid.as_str()));
            let got_seq = param["replacementSeqNumber"]
                .as_u64()
                .expect("replacementSeqNumber u64 must be present");
            assert_eq!(got_seq, seq);
            assert!(got_seq > prev_seq, "replacementSeqNumber must strictly increase");
            prev_seq = got_seq;
        }

        // 3. Monotonic replacementSeqNumber on shaped builder bundles when uuid & support present.
        let shaped_with_seq = shape_builder_bundle_json_rpc_with_seq(
            &txs,
            &block_hex,
            Some(&wire_uuid),
            Some(42),
            None,
            true,
            true,
        )
        .expect("shaped with seq")
        .expect("some payload");
        let parsed_shaped: serde_json::Value =
            serde_json::from_str(&shaped_with_seq).expect("valid JSON-RPC");
        assert_eq!(
            parsed_shaped["params"][0]["replacementSeqNumber"].as_u64(),
            Some(42)
        );
        assert_eq!(
            parsed_shaped["params"][0]["replacementUuid"].as_str(),
            Some(wire_uuid.as_str())
        );

        // 4. Omit `replacementSeqNumber` when `replacement_uuid` is None/empty or unsupported!
        let no_uuid_ss =
            build_safe_state_stream_bundle_json_rpc_with_seq(raw_tx, target_block, None, Some(99))
                .expect("no uuid ss");
        assert!(
            !no_uuid_ss.contains("replacementSeqNumber"),
            "missing replacementUuid must omit replacementSeqNumber: {no_uuid_ss}"
        );
        let empty_uuid_ss = build_safe_state_stream_bundle_json_rpc_with_seq(
            raw_tx,
            target_block,
            Some(""),
            Some(99),
        )
        .expect("empty uuid ss");
        assert!(!empty_uuid_ss.contains("replacementSeqNumber"));

        let unsupported_builder = shape_builder_bundle_json_rpc_with_seq(
            &txs,
            &block_hex,
            Some(&wire_uuid),
            Some(99),
            None,
            false,
            true,
        )
        .expect("unsupported builder")
        .expect("some payload");
        assert!(
            !unsupported_builder.contains("replacementUuid")
                && !unsupported_builder.contains("replacementSeqNumber"),
            "builder without replacementUuid support must omit both fields: {unsupported_builder}"
        );
    }

    #[test]
    fn track1_b0_mev_share_wire_encoding_privacy_builders_and_omission() {
        let victim_hash = format!("0x{}", "AB".repeat(32));
        let victim_hash_lower = victim_hash.to_lowercase();
        let raw_tx = "0x02f80501";
        let target_block = 26_708_685u64;

        // 1. `None` omits `privacy` completely (byte-exact parity with legacy wrapper).
        let legacy = encode_mev_share_send_bundle_json_rpc(
            std::slice::from_ref(&victim_hash),
            raw_tx,
            target_block,
        )
        .expect("legacy mev_sendBundle");
        let with_none = encode_mev_share_send_bundle_json_rpc_with_privacy(
            std::slice::from_ref(&victim_hash),
            raw_tx,
            target_block,
            None,
        )
        .expect("mev_sendBundle with None privacy");
        assert_eq!(legacy, with_none);
        assert!(
            !with_none.contains("privacy"),
            "builders=None must omit privacy object: {with_none}"
        );

        // 2. Full default Bundle A builder list preserves exact Flashbots registered casing.
        let full_builders = default_mev_share_privacy_builders();
        let full_json = encode_mev_share_send_bundle_json_rpc_with_privacy(
            std::slice::from_ref(&victim_hash),
            raw_tx,
            target_block,
            Some(&full_builders),
        )
        .expect("mev_sendBundle with full builders");
        assert_eq!(
            full_json,
            format!(
                r#"{{"jsonrpc":"2.0","id":1,"method":"mev_sendBundle","params":[{{"version":"v0.1","inclusion":{{"block":"0x1978acd","maxBlock":"0x1978acd"}},"body":[{{"hash":"{victim_hash_lower}"}},{{"tx":"{raw_tx}","canRevert":false}}],"privacy":{{"builders":["flashbots","beaverbuild.org","Titan","builder0x69","f1b.io"]}}}}]}}"#
            )
        );

        // 3. Single-builder Bundle B targeting `["Titan"]`.
        let titan_only = vec!["Titan".to_string()];
        let titan_json = encode_mev_share_send_bundle_json_rpc_with_privacy(
            std::slice::from_ref(&victim_hash),
            raw_tx,
            target_block,
            Some(&titan_only),
        )
        .expect("mev_sendBundle with single builder");
        let parsed: serde_json::Value =
            serde_json::from_str(&titan_json).expect("parse titan mev_sendBundle json");
        assert_eq!(
            parsed["params"][0]["privacy"]["builders"],
            serde_json::json!(["Titan"])
        );

        // 4. Fail-closed on explicitly empty or blank `privacy.builders` slice.
        assert!(encode_mev_share_send_bundle_json_rpc_with_privacy(
            std::slice::from_ref(&victim_hash),
            raw_tx,
            target_block,
            Some(&[]),
        )
        .is_err());
        let blank_entry = vec!["Titan".to_string(), "   ".to_string()];
        assert!(encode_mev_share_send_bundle_json_rpc_with_privacy(
            std::slice::from_ref(&victim_hash),
            raw_tx,
            target_block,
            Some(&blank_entry),
        )
        .is_err());
    }

    #[test]
    fn track1_b0_resolve_mev_share_privacy_builders_bundle_a_b_and_fail_closed() {
        let default_builders = default_mev_share_privacy_builders();
        let default_map = default_mev_share_stream_builder_map();

        // Bundle A (`None`) -> full default registered Flashbots builder list.
        let bundle_a =
            resolve_mev_share_privacy_builders(None, &default_builders, &default_map)
                .expect("Bundle A default builders");
        assert_eq!(
            bundle_a,
            vec![
                "flashbots",
                "beaverbuild.org",
                "Titan",
                "builder0x69",
                "f1b.io"
            ]
        );

        // Bundle A with custom configured builder list (deduplicates & trims, preserves exact casing).
        let custom_a = vec![
            " Titan ".to_string(),
            "rsync".to_string(),
            "Titan".to_string(),
            " ".to_string(),
        ];
        assert_eq!(
            resolve_mev_share_privacy_builders(None, &custom_a, &default_map)
                .expect("Bundle A custom builders"),
            vec!["Titan", "rsync"]
        );

        // Bundle A with empty default_builders fails closed.
        assert!(resolve_mev_share_privacy_builders(None, &[], &default_map).is_err());

        // Bundle B built-in canonical mappings (works both with default_map and empty override map).
        for (stream, expected) in [
            ("titan-eu", "Titan"),
            ("Titan-EU", "Titan"),
            ("titan", "Titan"),
            ("beaverbuild", "beaverbuild.org"),
            ("rsync", "rsync"),
            ("flashbots", "flashbots"),
        ] {
            assert_eq!(
                resolve_mev_share_privacy_builders(
                    Some(stream),
                    &default_builders,
                    &default_map
                )
                .expect("built-in Bundle B mapping"),
                vec![expected.to_string()],
                "stream={stream} with default_map"
            );
            assert_eq!(
                resolve_mev_share_privacy_builders(
                    Some(stream),
                    &default_builders,
                    &BTreeMap::new()
                )
                .expect("built-in Bundle B fallback mapping"),
                vec![expected.to_string()],
                "stream={stream} with empty override map"
            );
        }

        // Bundle B unmapped streams MUST fail closed (NEVER fall back to full list!).
        for unmapped in ["bombora", "unknown-stream", "", "   "] {
            let err = resolve_mev_share_privacy_builders(
                Some(unmapped),
                &default_builders,
                &default_map,
            )
            .expect_err("unmapped overlay stream must fail closed");
            assert!(
                err.contains("mev_share_unmapped_overlay_builder_stream"),
                "unexpected err for '{unmapped}': {err}"
            );
        }

        // Config extensibility & override: map bombora explicitly, override titan-eu, and disable rsync.
        let mut custom_map = default_map.clone();
        custom_map.insert("bombora".to_string(), "BomboraBuilder".to_string());
        custom_map.insert("titan-eu".to_string(), "TitanCustom".to_string());
        custom_map.insert("rsync".to_string(), "".to_string());
        assert_eq!(
            resolve_mev_share_privacy_builders(
                Some("bombora"),
                &default_builders,
                &custom_map
            )
            .expect("explicitly mapped bombora"),
            vec!["BomboraBuilder"]
        );
        assert_eq!(
            resolve_mev_share_privacy_builders(
                Some("titan-eu"),
                &default_builders,
                &custom_map
            )
            .expect("overridden titan-eu"),
            vec!["TitanCustom"]
        );
        assert!(resolve_mev_share_privacy_builders(
            Some("rsync"),
            &default_builders,
            &custom_map
        )
        .is_err());
    }

    #[test]
    fn r002_bug3_mev_share_wire_encoder_enforces_single_unique_non_zero_hash() {
        let hint_hash_lower = format!("0x{}", "8b".repeat(32));
        let hint_hash_upper = format!("0X{}", "8B".repeat(32));
        let inner_tx_hash = format!("0x{}", "f2".repeat(32));
        let zero_hash = format!("0x{}", "00".repeat(32));
        let raw_tx = "0x02f80501";
        let target_block = 26_750_884u64;
        let builders = vec!["Titan".to_string()];

        // 1. Single valid hash succeeds with exact 2-element body (`[{"hash": ...}, {"tx": ..., "canRevert": false}]`).
        let single_json = encode_mev_share_send_bundle_json_rpc_with_privacy_and_span(
            std::slice::from_ref(&hint_hash_lower),
            raw_tx,
            target_block,
            2,
            Some(&builders),
        )
        .expect("single hash must succeed");
        let parsed_single: serde_json::Value =
            serde_json::from_str(&single_json).expect("valid single JSON");
        assert_eq!(
            parsed_single["params"][0]["body"],
            serde_json::json!([
                { "hash": hint_hash_lower },
                { "tx": raw_tx, "canRevert": false }
            ])
        );

        // 2. Identical duplicate hash (different case) deduplicates cleanly to 1 hash entry.
        let dup_json = encode_mev_share_send_bundle_json_rpc_with_privacy_and_span(
            &[hint_hash_lower.clone(), hint_hash_upper],
            raw_tx,
            target_block,
            2,
            Some(&builders),
        )
        .expect("case-insensitive duplicate hash must deduplicate cleanly");
        assert_eq!(dup_json, single_json);

        // 3. Two distinct hashes (`[hint_hash, inner_tx_hash]`) MUST fail closed!
        let err_multi = encode_mev_share_send_bundle_json_rpc_with_privacy_and_span(
            &[hint_hash_lower, inner_tx_hash],
            raw_tx,
            target_block,
            2,
            Some(&builders),
        )
        .expect_err("two distinct hashes must fail closed");
        assert!(
            err_multi.contains("mev_share_invalid_victim_hash_count"),
            "unexpected multi-hash err: {err_multi}"
        );

        // 4. Empty slice MUST fail closed!
        let err_empty = encode_mev_share_send_bundle_json_rpc_with_privacy_and_span(
            &[],
            raw_tx,
            target_block,
            1,
            Some(&builders),
        )
        .expect_err("empty victim hashes must fail closed");
        assert!(
            err_empty.contains("mev_share_invalid_victim_hash_count"),
            "unexpected empty-hash err: {err_empty}"
        );

        // 5. Zero, blank, or malformed hashes MUST fail closed!
        for bad in [zero_hash, "   ".to_string(), "0x1234".to_string()] {
            let err_bad = encode_mev_share_send_bundle_json_rpc_with_privacy_and_span(
                std::slice::from_ref(&bad),
                raw_tx,
                target_block,
                1,
                Some(&builders),
            )
            .expect_err("invalid hash must fail closed");
            assert!(
                err_bad.contains("mev_share_invalid_victim_hash"),
                "unexpected invalid-hash err for '{bad}': {err_bad}"
            );
        }
    }
}
