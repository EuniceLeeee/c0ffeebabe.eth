//! Pure Rust authenticated R2 receipt and `RuntimeHopFailed` envelope decoders.
//!
//! Zero JS binding dependencies: this module is pure Rust so both the current bridge
//! and a future all-Rust runtime call the single authoritative decoder with zero rewrite.
//!
//! Covers all three production receipt/revert formats with 100% byte-identical parity:
//! 1. `RuntimeHopFailed(uint256 hop, address target, bytes32 flowHash, bytes reason, bytes32 proof)`
//!    fixed-layout canonical ABI parser + `keccak256` proof verifier (replaces duplicated TS
//!    implementations in `startup-prefix-program.ts`, `node-program-quote.ts`, and `direct-revert-hop.ts`).
//! 2. `StartupPrefixReceipt(uint256,uint256,uint256,uint256)` log receipt continuity decoder
//!    (`startup-prefix-program.ts:L194-L219`) and nested `startupPrefixFailure` unwrapper (`L223-L251`).
//! 3. `NodeProgramQuote` terminal-revert receipt verifier (`node-program-quote.ts:L157-L178`).

use alloy_primitives::U256;

use crate::keccak::keccak256_raw;

/// Maximum safe JS integer (`2^53 - 1`), matching `Number.isSafeInteger` in TS.
const MAX_SAFE_REASON_BYTES: u64 = 9_007_199_254_740_991;

/// Maximum nested `RuntimeHopFailed` unwrap depth for `startupPrefixFailure` (Codex 02).
pub const STARTUP_FAILURE_MAX_DEPTH: usize = 8;

/// Precomputed 4-byte selector of
/// `error RuntimeHopFailed(uint256 hop, address target, bytes32 flowHash, bytes reason, bytes32 proof)`.
#[inline]
pub fn runtime_hop_failed_selector() -> [u8; 4] {
    let digest = keccak256_raw(b"RuntimeHopFailed(uint256,address,bytes32,bytes,bytes32)");
    [digest[0], digest[1], digest[2], digest[3]]
}

/// Precomputed 32-byte event topic of
/// `StartupPrefixReceipt(uint256,uint256,uint256,uint256)`.
#[inline]
pub fn startup_receipt_topic() -> [u8; 32] {
    keccak256_raw(b"StartupPrefixReceipt(uint256,uint256,uint256,uint256)")
}

/// Default tag for `node-program-quote.ts` (`keccak256("mev.node-program-quote.receipt.v2")`).
#[inline]
pub fn node_program_quote_receipt_tag() -> [u8; 32] {
    keccak256_raw(b"mev.node-program-quote.receipt.v2")
}

/// Pure Rust decoding errors matching the exact TS error contracts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReceiptDecodeError {
    MissingReceipts,
    InvalidReceipt,
    ContinuityMismatch,
    CoverageMismatch,
    MissingAuthenticatedReceipt,
    AuthenticationFailed,
    InvalidReceiptShape,
    InvalidHex(&'static str),
}

impl std::fmt::Display for ReceiptDecodeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::MissingReceipts => write!(f, "startup prefix receipts missing"),
            Self::InvalidReceipt => write!(f, "invalid startup prefix receipt"),
            Self::ContinuityMismatch => write!(f, "startup prefix receipt continuity mismatch"),
            Self::CoverageMismatch => write!(f, "startup prefix receipt coverage mismatch"),
            Self::MissingAuthenticatedReceipt => {
                write!(f, "node quote missing authenticated receipt")
            }
            Self::AuthenticationFailed => write!(f, "node quote receipt authentication failed"),
            Self::InvalidReceiptShape => write!(f, "node receipt shape"),
            Self::InvalidHex(ctx) => write!(f, "invalid hex for {ctx}"),
        }
    }
}

impl std::error::Error for ReceiptDecodeError {}

/// Single authenticated `RuntimeHopFailed` envelope decoded from canonical ABI bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedRuntimeHopFailed {
    /// Raw 32-byte big-endian `uint256 hop` value.
    pub hop: U256,
    /// Authenticated 20-byte `address target`.
    pub call_target: [u8; 20],
    /// Authenticated 32-byte `bytes32 flowHash`.
    pub flow_hash: [u8; 32],
    /// Opaque inner `bytes reason` payload.
    pub reason: Vec<u8>,
}

/// Decoded nested failure from `startupPrefixFailure` (`startup-prefix-program.ts:L223-L251`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StartupPrefixFailureDecoded {
    /// Logical hop index: `-1` for initial native->WETH seed, `0..legs_len` for legs.
    pub hop: i32,
    /// Lowercase `0x`-prefixed 20-byte call target address.
    pub call_target: String,
    /// Lowercase `0x`-prefixed hex reason bytes.
    pub reason: String,
}

/// Raw receipt log input for `decode_startup_prefix_receipts`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawReceiptLog {
    pub address: String,
    pub topics: Vec<String>,
    pub data: String,
}

/// Decoded `StartupPrefixReceipt` log entry (`startup-prefix-program.ts:L23-L30`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StartupPrefixReceiptDecoded {
    /// `-1` for the initial native -> WETH seed; `0..legs_len` for actual legs.
    pub hop: i32,
    pub amount_in: U256,
    pub amount_spent: U256,
    pub amount_out: U256,
}

/// Decoded `node-program-quote.ts` terminal revert receipt (`L157-L178`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeProgramQuoteReceiptDecoded {
    pub before: Vec<U256>,
    pub after: Vec<U256>,
    pub output: Option<Vec<u8>>,
}

#[inline]
fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Strict `0x`-prefixed even-length hex decoder (matches `/^0x[0-9a-fA-F]*$/` + byte-aligned).
pub fn decode_prefixed_hex(s: &str) -> Option<Vec<u8>> {
    let raw = s.as_bytes();
    if raw.len() < 2 || raw[0] != b'0' || raw[1] != b'x' {
        return None;
    }
    let body = &raw[2..];
    if body.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(body.len() / 2);
    for chunk in body.chunks_exact(2) {
        let hi = hex_nibble(chunk[0])?;
        let lo = hex_nibble(chunk[1])?;
        out.push((hi << 4) | lo);
    }
    Some(out)
}

/// Strict `0x`-prefixed fixed-size hex decoder (e.g. 20 bytes for address, 32 bytes for bytes32).
pub fn decode_fixed_hex<const N: usize>(s: &str) -> Option<[u8; N]> {
    let raw = s.as_bytes();
    if raw.len() != 2 + N * 2 || raw[0] != b'0' || raw[1] != b'x' {
        return None;
    }
    let body = &raw[2..];
    let mut out = [0u8; N];
    for i in 0..N {
        let hi = hex_nibble(body[i * 2])?;
        let lo = hex_nibble(body[i * 2 + 1])?;
        out[i] = (hi << 4) | lo;
    }
    Some(out)
}

/// Format bytes as lowercase `0x`-prefixed hex.
#[inline]
pub fn encode_prefixed_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = Vec::with_capacity(2 + bytes.len() * 2);
    out.push(b'0');
    out.push(b'x');
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize]);
        out.push(HEX[(b & 0x0f) as usize]);
    }
    // Safe: ASCII hex bytes only.
    String::from_utf8(out).unwrap()
}

/// Parse canonical ABI `RuntimeHopFailed(uint256,address,bytes32,bytes,bytes32)` bytes and
/// verify its `keccak256(abi.encode(key, hop, target, flowHash, keccak256(reason)))` proof.
///
/// Enforces strict canonical ABI layout identically to `ABI.encodeErrorResult(decoded) === raw`:
/// - 4-byte selector match
/// - `address target` upper 12 bytes are zero
/// - dynamic `reason` offset word is exactly `0xa0` (160)
/// - `reason.length` upper 24 bytes are zero, `size <= MAX_SAFE_REASON_BYTES`,
///   and total body length is exactly `192 + ceil(size / 32) * 32`
/// - every trailing padding byte after `reason` is `0x00`
/// - 160-byte stack preimage `keccak256` proof matches word 4 byte-for-byte
///
/// When `require_zero_hop` is `true`, additionally enforces `hop == 0` (matching Codex 02
/// `startupPrefixFailure` and `node-program-quote.ts`).
pub fn decode_runtime_hop_failed_bytes(
    raw: &[u8],
    key: &[u8; 32],
    require_zero_hop: bool,
) -> Option<VerifiedRuntimeHopFailed> {
    // 4-byte selector + 6 static 32-byte words (5 head words + 1 dynamic length word) = 196 bytes minimum.
    if raw.len() < 4 + 192 {
        return None;
    }
    let selector = runtime_hop_failed_selector();
    if raw[0..4] != selector {
        return None;
    }
    let body = &raw[4..];

    // Word 0 (`body[0..32]`): `uint256 hop`.
    if require_zero_hop && body[0..32].iter().any(|&b| b != 0) {
        return None;
    }

    // Word 1 (`body[32..64]`): `address target` must have 12 leading zero bytes.
    if body[32..44].iter().any(|&b| b != 0) {
        return None;
    }

    // Word 3 (`body[96..128]`): canonical ABI offset for `bytes reason` must be exactly 0xa0 (160).
    if body[96..127].iter().any(|&b| b != 0) || body[127] != 0xa0 {
        return None;
    }

    // Word 5 (`body[160..192]`): `uint256 reason.length`.
    if body[160..184].iter().any(|&b| b != 0) {
        return None;
    }
    let size_u64 = u64::from_be_bytes([
        body[184], body[185], body[186], body[187], body[188], body[189], body[190], body[191],
    ]);
    if size_u64 > MAX_SAFE_REASON_BYTES {
        return None;
    }
    let size = usize::try_from(size_u64).ok()?;
    let padded_words = size.checked_add(31)? / 32;
    let padded_len = padded_words.checked_mul(32)?;
    let expected_body_len = 192usize.checked_add(padded_len)?;
    if body.len() != expected_body_len {
        return None;
    }

    // Enforce zero tail padding after `reason` bytes (canonical ABI invariant).
    let reason_end = 192 + size;
    if body[reason_end..].iter().any(|&b| b != 0) {
        return None;
    }

    let reason_slice = &body[192..reason_end];
    let reason_hash = keccak256_raw(reason_slice);

    // Proof preimage: `abi.encode(bytes32 key, uint256 hop, address target, bytes32 flowHash, bytes32 keccak256(reason))`
    // is 5 static 32-byte words = 160 bytes on the stack (zero heap allocations).
    let mut preimage = [0u8; 160];
    preimage[0..32].copy_from_slice(key);
    preimage[32..128].copy_from_slice(&body[0..96]);
    preimage[128..160].copy_from_slice(&reason_hash);
    let expected_proof = keccak256_raw(&preimage);
    if expected_proof != body[128..160] {
        return None;
    }

    let mut call_target = [0u8; 20];
    call_target.copy_from_slice(&body[44..64]);
    let mut flow_hash = [0u8; 32];
    flow_hash.copy_from_slice(&body[64..96]);
    let hop = U256::from_be_slice(&body[0..32]);

    Some(VerifiedRuntimeHopFailed {
        hop,
        call_target,
        flow_hash,
        reason: reason_slice.to_vec(),
    })
}

/// Hex-string wrapper around [`decode_runtime_hop_failed_bytes`].
///
/// Matches `direct-revert-hop.ts:L70-L84` (with `require_zero_hop = false`) and
/// `node-program-quote.ts:L168-L177` (with `require_zero_hop = true`).
pub fn decode_runtime_hop_failed_hex(
    raw_hex: &str,
    key_hex: &str,
    require_zero_hop: bool,
) -> Option<VerifiedRuntimeHopFailed> {
    let key = decode_fixed_hex::<32>(key_hex)?;
    let raw = decode_prefixed_hex(raw_hex)?;
    decode_runtime_hop_failed_bytes(&raw, &key, require_zero_hop)
}

/// Encode a canonical ABI `RuntimeHopFailed(uint256,address,bytes32,bytes,bytes32)` payload
/// authenticated with `key` (useful for tests and native Rust simulator harnesses).
pub fn encode_authenticated_runtime_hop_failed(
    key: &[u8; 32],
    hop: U256,
    call_target: &[u8; 20],
    flow_hash: &[u8; 32],
    reason: &[u8],
) -> Vec<u8> {
    let selector = runtime_hop_failed_selector();
    let padded_len = reason.len().div_ceil(32) * 32;
    let mut out = vec![0u8; 4 + 192 + padded_len];
    out[0..4].copy_from_slice(&selector);

    let body = &mut out[4..];
    body[0..32].copy_from_slice(&hop.to_be_bytes::<32>());
    body[44..64].copy_from_slice(call_target);
    body[64..96].copy_from_slice(flow_hash);
    body[127] = 0xa0;

    let reason_hash = keccak256_raw(reason);
    let mut preimage = [0u8; 160];
    preimage[0..32].copy_from_slice(key);
    preimage[32..128].copy_from_slice(&body[0..96]);
    preimage[128..160].copy_from_slice(&reason_hash);
    let proof = keccak256_raw(&preimage);
    body[128..160].copy_from_slice(&proof);

    let len_bytes = (reason.len() as u64).to_be_bytes();
    body[184..192].copy_from_slice(&len_bytes);
    body[192..192 + reason.len()].copy_from_slice(reason);
    out
}

/// 100% byte-identical Pure Rust implementation of `startupPrefixFailure`
/// (`listener/src/searcher/simulator/startup-prefix-program.ts:L223-L251`, Codex 02).
pub fn decode_startup_prefix_failure(
    raw: &str,
    error_data: Option<&str>,
    key_hex: &str,
    diagnostic_flow_hashes: &[String],
    legs_len: usize,
) -> Option<StartupPrefixFailureDecoded> {
    // Conflict check: matching L225
    // `if (typeof errorData === "string" && errorData !== "0x" && raw !== "0x" && errorData.toLowerCase() !== raw.toLowerCase()) return;`
    if let Some(ed) = error_data {
        if ed != "0x" && raw != "0x" && !ed.eq_ignore_ascii_case(raw) {
            return None;
        }
    }
    let selected = if raw == "0x" {
        error_data.unwrap_or(raw)
    } else {
        raw
    };

    // Match L228: `if (!/^0x[0-9a-fA-F]{64}$/.test(key) || !/^0x[0-9a-fA-F]*$/.test(data)) return;`
    let key = decode_fixed_hex::<32>(key_hex)?;
    if selected.len() < 2 || !selected.starts_with("0x") {
        return None;
    }
    if !selected.as_bytes()[2..].iter().all(|&b| hex_nibble(b).is_some()) {
        return None;
    }
    // Parse diagnostic flow hashes once into fixed 32-byte words (invalid entries become None).
    let parsed_flows: Vec<Option<[u8; 32]>> = diagnostic_flow_hashes
        .iter()
        .map(|h| decode_fixed_hex::<32>(h))
        .collect();

    // If odd hex length, it cannot match any canonical ABI selector/body, so return None immediately
    // (identical to TS loop breaking at depth 0).
    let mut current_bytes = match decode_prefixed_hex(selected) {
        Some(b) => b,
        None => return None,
    };

    let mut result: Option<(i32, [u8; 20], Vec<u8>)> = None;
    for _depth in 0..STARTUP_FAILURE_MAX_DEPTH {
        let Some(env) = decode_runtime_hop_failed_bytes(&current_bytes, &key, true) else {
            break;
        };
        let Some(flow_idx) = parsed_flows
            .iter()
            .position(|opt| opt.is_some_and(|h| h == env.flow_hash))
        else {
            break;
        };
        let logical_hop = (flow_idx as isize) - 1;
        if logical_hop < -1 || logical_hop >= (legs_len as isize) {
            break;
        }
        let next_reason = env.reason;
        current_bytes = next_reason.clone();
        result = Some((logical_hop as i32, env.call_target, next_reason));
    }

    result.map(|(hop, target, reason)| StartupPrefixFailureDecoded {
        hop,
        call_target: encode_prefixed_hex(&target),
        reason: encode_prefixed_hex(&reason),
    })
}

/// 100% byte-identical Pure Rust implementation of `startupPrefixReceipts`
/// (`listener/src/searcher/simulator/startup-prefix-program.ts:L194-L219`).
pub fn decode_startup_prefix_receipts(
    logs: &[RawReceiptLog],
    recorder_hex: &str,
    expected_amount: U256,
    funding_context: usize,
    legs_len: usize,
) -> Result<Vec<StartupPrefixReceiptDecoded>, ReceiptDecodeError> {
    let recorder = decode_fixed_hex::<20>(recorder_hex)
        .ok_or(ReceiptDecodeError::InvalidHex("recorder"))?;
    let expected_topic = startup_receipt_topic();
    let mut receipts: Vec<StartupPrefixReceiptDecoded> = Vec::with_capacity(legs_len + 1);

    for log in logs {
        let Some(log_addr) = decode_fixed_hex::<20>(&log.address) else {
            continue;
        };
        if log_addr != recorder {
            continue;
        }
        if log.topics.len() != 1 {
            return Err(ReceiptDecodeError::InvalidReceipt);
        }
        let Some(topic0) = decode_fixed_hex::<32>(&log.topics[0]) else {
            return Err(ReceiptDecodeError::InvalidReceipt);
        };
        if topic0 != expected_topic {
            return Err(ReceiptDecodeError::InvalidReceipt);
        }
        let Some(data) = decode_fixed_hex::<128>(&log.data) else {
            return Err(ReceiptDecodeError::InvalidReceipt);
        };

        let hop = U256::from_be_slice(&data[0..32]);
        let amount_in = U256::from_be_slice(&data[32..64]);
        let amount_out = U256::from_be_slice(&data[64..96]);
        let amount_spent = U256::from_be_slice(&data[96..128]);

        let is_first = receipts.is_empty();
        let expected_hop_usize = if is_first {
            funding_context
        } else {
            receipts.len() - 1
        };
        let expected_in = receipts
            .last()
            .map(|r| r.amount_out)
            .unwrap_or(expected_amount);

        if hop != U256::from(expected_hop_usize as u64)
            || amount_in != expected_in
            || amount_spent > amount_in
            || (is_first && (amount_out != expected_amount || amount_spent != expected_amount))
        {
            return Err(ReceiptDecodeError::ContinuityMismatch);
        }

        receipts.push(StartupPrefixReceiptDecoded {
            hop: if is_first {
                -1
            } else {
                expected_hop_usize as i32
            },
            amount_in,
            amount_spent,
            amount_out,
        });
    }

    if receipts.len() != legs_len + 1 {
        return Err(ReceiptDecodeError::CoverageMismatch);
    }
    Ok(receipts)
}

/// 100% byte-identical Pure Rust implementation of `buildNodeProgramQuote().read(reason)`
/// (`listener/src/searcher/simulator/node-program-quote.ts:L157-L163`).
pub fn decode_node_program_quote_reason_bytes(
    reason: &[u8],
    expected_tag: &[u8; 32],
    observation_count: usize,
    output_words: Option<usize>,
) -> Result<NodeProgramQuoteReceiptDecoded, ReceiptDecodeError> {
    let out_w = output_words.unwrap_or(0);
    let expected_len = 32usize
        .checked_add(observation_count.checked_mul(64).ok_or(ReceiptDecodeError::InvalidReceiptShape)?)
        .and_then(|v| v.checked_add(out_w.checked_mul(32)?))
        .ok_or(ReceiptDecodeError::InvalidReceiptShape)?;
    if reason.len() != expected_len || &reason[0..32] != expected_tag {
        return Err(ReceiptDecodeError::InvalidReceiptShape);
    }

    let word = |i: usize| -> U256 {
        let start = 32 + i * 32;
        U256::from_be_slice(&reason[start..start + 32])
    };
    let mut before = Vec::with_capacity(observation_count);
    for i in 0..observation_count {
        before.push(word(i));
    }
    let mut after = Vec::with_capacity(observation_count);
    for i in 0..observation_count {
        after.push(word(observation_count + out_w + i));
    }
    let output = output_words.map(|w| {
        let start = 32 + observation_count * 32;
        let end = start + w * 32;
        reason[start..end].to_vec()
    });
    Ok(NodeProgramQuoteReceiptDecoded {
        before,
        after,
        output,
    })
}

/// 100% byte-identical Pure Rust implementation of `buildNodeProgramQuote().decode(data)`
/// (`listener/src/searcher/simulator/node-program-quote.ts:L168-L178`), replacing the slow
/// `ERROR.parseError` + `ERROR.encodeErrorResult` ethers round-trip with fixed-layout parsing.
pub fn decode_node_program_quote_receipt(
    data_hex: &str,
    key_hex: &str,
    recorder_hex: &str,
    flow_hash_hex: &str,
    expected_tag_hex: Option<&str>,
    observation_count: usize,
    output_words: Option<usize>,
) -> Result<NodeProgramQuoteReceiptDecoded, ReceiptDecodeError> {
    let key = decode_fixed_hex::<32>(key_hex)
        .ok_or(ReceiptDecodeError::InvalidHex("key"))?;
    let recorder = decode_fixed_hex::<20>(recorder_hex)
        .ok_or(ReceiptDecodeError::InvalidHex("recorder"))?;
    let expected_flow = decode_fixed_hex::<32>(flow_hash_hex)
        .ok_or(ReceiptDecodeError::InvalidHex("flowHash"))?;
    let expected_tag = match expected_tag_hex {
        Some(t) => decode_fixed_hex::<32>(t).ok_or(ReceiptDecodeError::InvalidHex("tag"))?,
        None => node_program_quote_receipt_tag(),
    };
    let raw = decode_prefixed_hex(data_hex)
        .ok_or(ReceiptDecodeError::MissingAuthenticatedReceipt)?;

    // First check structural canonical ABI validity (selector + layout) separately from auth
    // so error variants match `node-program-quote.ts:L171` vs `L176`.
    if raw.len() < 4 + 192 || raw[0..4] != runtime_hop_failed_selector() {
        return Err(ReceiptDecodeError::MissingAuthenticatedReceipt);
    }
    let body = &raw[4..];
    if body[32..44].iter().any(|&b| b != 0)
        || body[96..127].iter().any(|&b| b != 0)
        || body[127] != 0xa0
        || body[160..184].iter().any(|&b| b != 0)
    {
        return Err(ReceiptDecodeError::MissingAuthenticatedReceipt);
    }
    let size_u64 = u64::from_be_bytes([
        body[184], body[185], body[186], body[187], body[188], body[189], body[190], body[191],
    ]);
    if size_u64 > MAX_SAFE_REASON_BYTES {
        return Err(ReceiptDecodeError::MissingAuthenticatedReceipt);
    }
    let size = usize::try_from(size_u64)
        .map_err(|_| ReceiptDecodeError::MissingAuthenticatedReceipt)?;
    let padded_len = size
        .checked_add(31)
        .map(|v| (v / 32) * 32)
        .ok_or(ReceiptDecodeError::MissingAuthenticatedReceipt)?;
    if body.len() != 192 + padded_len || body[192 + size..].iter().any(|&b| b != 0) {
        return Err(ReceiptDecodeError::MissingAuthenticatedReceipt);
    }

    let env = decode_runtime_hop_failed_bytes(&raw, &key, true)
        .ok_or(ReceiptDecodeError::AuthenticationFailed)?;
    if env.call_target != recorder || env.flow_hash != expected_flow {
        return Err(ReceiptDecodeError::AuthenticationFailed);
    }

    decode_node_program_quote_reason_bytes(&env.reason, &expected_tag, observation_count, output_words)
}

// ---------------------------------------------------------------------------
// Solidity Standard Revert Decoders & Runtime Hop Attribution (G10-2)
// Re-exported from `/rust-anything`-gated `deadline_grid_abi` so TS `revert-hop.ts`
// delegates 100% to Rust without `ethers` `Interface`.
// ---------------------------------------------------------------------------

pub use crate::deadline_grid_abi::{
    decode_revert_summary, decode_solidity_error_string_bytes, decode_solidity_error_string_hex,
    decode_solidity_panic_code_bytes, decode_solidity_revert_bytes, decode_solidity_revert_hex,
    reverted_runtime_hop, runtime_program_matches_call, RevertCallFrame, RevertEdge, RevertPlan,
    RevertPlanNode, RevertSummary, SolidityRevertDecoded, ERROR_STRING_SELECTOR,
    PANIC_UINT256_SELECTOR,
};

#[cfg(test)]
mod tests {
    use super::*;

    fn make_flow_hash(seed: u8) -> [u8; 32] {
        keccak256_raw(&[seed; 32])
    }

    #[test]
    fn a06_r2_receipt_decode_byte_parity_success_fail_nested_and_node_quote() {
        // 1. Verify exact EVM selectors & topics match ethers/Solidity keccak256.
        let selector = runtime_hop_failed_selector();
        assert_eq!(
            selector,
            keccak256_raw(b"RuntimeHopFailed(uint256,address,bytes32,bytes,bytes32)")[..4]
        );
        let receipt_topic = startup_receipt_topic();
        assert_eq!(
            receipt_topic,
            keccak256_raw(b"StartupPrefixReceipt(uint256,uint256,uint256,uint256)")
        );

        let key = [0x42u8; 32];
        let key_hex = encode_prefixed_hex(&key);
        let target_outer = [0x11u8; 20];
        let target_inner = [0x22u8; 20];
        let flow_seed = make_flow_hash(0x01);
        let flow_hop0 = make_flow_hash(0x02);
        let flow_hop1 = make_flow_hash(0x03);
        let diag_flows = vec![
            encode_prefixed_hex(&flow_seed),
            encode_prefixed_hex(&flow_hop0),
            encode_prefixed_hex(&flow_hop1),
        ];

        // 2. Single-layer & nested RuntimeHopFailed unwrapping (Codex 02 startupPrefixFailure parity).
        let leaf_reason = vec![0x08, 0xc3, 0x79, 0xa0, 0xde, 0xad, 0xbe, 0xef];
        let inner_env = encode_authenticated_runtime_hop_failed(
            &key,
            U256::ZERO,
            &target_inner,
            &flow_hop1,
            &leaf_reason,
        );
        let outer_env = encode_authenticated_runtime_hop_failed(
            &key,
            U256::ZERO,
            &target_outer,
            &flow_hop0,
            &inner_env,
        );
        let outer_hex = encode_prefixed_hex(&outer_env);

        let decoded_nested =
            decode_startup_prefix_failure(&outer_hex, None, &key_hex, &diag_flows, 2)
                .expect("nested authenticated envelope must unwrap to deepest hop");
        assert_eq!(decoded_nested.hop, 1);
        assert_eq!(decoded_nested.call_target, encode_prefixed_hex(&target_inner));
        assert_eq!(decoded_nested.reason, encode_prefixed_hex(&leaf_reason));

        // Upper-case hex input & matching errorData succeeds, conflicting errorData fails closed!
        let upper_hex = format!("0x{}", outer_hex[2..].to_ascii_uppercase());
        assert_eq!(
            decode_startup_prefix_failure(&upper_hex, Some(&outer_hex), &key_hex, &diag_flows, 2),
            Some(decoded_nested.clone())
        );
        assert_eq!(
            decode_startup_prefix_failure("0x", Some(&outer_hex), &key_hex, &diag_flows, 2),
            Some(decoded_nested.clone())
        );
        assert_eq!(
            decode_startup_prefix_failure(&outer_hex, Some("0xdeadbeef"), &key_hex, &diag_flows, 2),
            None
        );

        // Tampered proof or non-zero padding byte MUST fail closed!
        let mut bad_proof = outer_env.clone();
        bad_proof[4 + 128] ^= 0x01;
        assert_eq!(
            decode_startup_prefix_failure(
                &encode_prefixed_hex(&bad_proof),
                None,
                &key_hex,
                &diag_flows,
                2
            ),
            None
        );
        let mut non_canonical_pad = encode_authenticated_runtime_hop_failed(
            &key,
            U256::ZERO,
            &target_inner,
            &flow_hop1,
            &[0xaa, 0xbb, 0xcc],
        );
        // Flip a trailing zero padding byte inside the 32-byte word.
        let last_idx = non_canonical_pad.len() - 1;
        non_canonical_pad[last_idx] = 0x01;
        assert_eq!(
            decode_runtime_hop_failed_bytes(&non_canonical_pad, &key, true),
            None
        );

        // Non-zero hop: rejected when require_zero_hop = true (startup/node), accepted when false (direct-revert-hop)!
        let hop3_env = encode_authenticated_runtime_hop_failed(
            &key,
            U256::from(3u64),
            &target_inner,
            &flow_hop1,
            &leaf_reason,
        );
        assert_eq!(decode_runtime_hop_failed_bytes(&hop3_env, &key, true), None);
        let verified_hop3 = decode_runtime_hop_failed_bytes(&hop3_env, &key, false)
            .expect("direct-revert-hop generic verifier must accept arbitrary uint256 hop");
        assert_eq!(verified_hop3.hop, U256::from(3u64));
        assert_eq!(verified_hop3.call_target, target_inner);
        assert_eq!(verified_hop3.flow_hash, flow_hop1);
        assert_eq!(verified_hop3.reason, leaf_reason);

        // 3. StartupPrefixReceipt success + continuity failure parity.
        let recorder = [0x99u8; 20];
        let recorder_hex = encode_prefixed_hex(&recorder);
        let mk_receipt_data = |hop: u64, ain: u128, aout: u128, asp: u128| -> String {
            let mut buf = [0u8; 128];
            buf[0..32].copy_from_slice(&U256::from(hop).to_be_bytes::<32>());
            buf[32..64].copy_from_slice(&U256::from(ain).to_be_bytes::<32>());
            buf[64..96].copy_from_slice(&U256::from(aout).to_be_bytes::<32>());
            buf[96..128].copy_from_slice(&U256::from(asp).to_be_bytes::<32>());
            encode_prefixed_hex(&buf)
        };
        let topic_hex = encode_prefixed_hex(&receipt_topic);
        let logs = vec![
            // Noise log from another contract must be ignored.
            RawReceiptLog {
                address: encode_prefixed_hex(&[0xaa; 20]),
                topics: vec!["0x00".to_string()],
                data: "0x".to_string(),
            },
            // Seed receipt (hop = funding_context = 2)
            RawReceiptLog {
                address: recorder_hex.clone(),
                topics: vec![topic_hex.clone()],
                data: mk_receipt_data(2, 1_000, 1_000, 1_000),
            },
            // Leg 0
            RawReceiptLog {
                address: recorder_hex.clone(),
                topics: vec![topic_hex.clone()],
                data: mk_receipt_data(0, 1_000, 2_500, 950),
            },
            // Leg 1
            RawReceiptLog {
                address: recorder_hex.clone(),
                topics: vec![topic_hex.clone()],
                data: mk_receipt_data(1, 2_500, 4_000, 2_500),
            },
        ];
        let parsed = decode_startup_prefix_receipts(&logs, &recorder_hex, U256::from(1_000u64), 2, 2)
            .expect("valid receipt chain must decode");
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0].hop, -1);
        assert_eq!(parsed[0].amount_out, U256::from(1_000u64));
        assert_eq!(parsed[1].hop, 0);
        assert_eq!(parsed[1].amount_spent, U256::from(950u64));
        assert_eq!(parsed[1].amount_out, U256::from(2_500u64));
        assert_eq!(parsed[2].hop, 1);
        assert_eq!(parsed[2].amount_out, U256::from(4_000u64));

        // Broken continuity (amountIn mismatch on leg 1) fails closed.
        let mut bad_logs = logs.clone();
        bad_logs[3].data = mk_receipt_data(1, 2_499, 4_000, 2_499);
        assert_eq!(
            decode_startup_prefix_receipts(&bad_logs, &recorder_hex, U256::from(1_000u64), 2, 2),
            Err(ReceiptDecodeError::ContinuityMismatch)
        );
        // Missing leg receipt fails closed with CoverageMismatch.
        assert_eq!(
            decode_startup_prefix_receipts(&logs[..3], &recorder_hex, U256::from(1_000u64), 2, 2),
            Err(ReceiptDecodeError::CoverageMismatch)
        );

        // 4. NodeProgramQuote receipt decode parity (node-program-quote.ts:L157-L178).
        let tag = node_program_quote_receipt_tag();
        let mut node_reason = Vec::with_capacity(32 * (1 + 2 * 2 + 1));
        node_reason.extend_from_slice(&tag);
        node_reason.extend_from_slice(&U256::from(100u64).to_be_bytes::<32>()); // before[0]
        node_reason.extend_from_slice(&U256::from(200u64).to_be_bytes::<32>()); // before[1]
        node_reason.extend_from_slice(&U256::from(0xabcd_u64).to_be_bytes::<32>()); // output[0]
        node_reason.extend_from_slice(&U256::from(150u64).to_be_bytes::<32>()); // after[0]
        node_reason.extend_from_slice(&U256::from(260u64).to_be_bytes::<32>()); // after[1]

        let node_env = encode_authenticated_runtime_hop_failed(
            &key,
            U256::ZERO,
            &recorder,
            &flow_hop0,
            &node_reason,
        );
        let decoded_node = decode_node_program_quote_receipt(
            &encode_prefixed_hex(&node_env),
            &key_hex,
            &recorder_hex,
            &encode_prefixed_hex(&flow_hop0),
            None,
            2,
            Some(1),
        )
        .expect("node quote receipt must decode");
        assert_eq!(decoded_node.before, vec![U256::from(100u64), U256::from(200u64)]);
        assert_eq!(decoded_node.after, vec![U256::from(150u64), U256::from(260u64)]);
        assert_eq!(
            decoded_node.output.as_deref(),
            Some(U256::from(0xabcd_u64).to_be_bytes::<32>().as_slice())
        );

        // Wrong recorder fails with AuthenticationFailed.
        assert_eq!(
            decode_node_program_quote_receipt(
                &encode_prefixed_hex(&node_env),
                &key_hex,
                &encode_prefixed_hex(&target_outer),
                &encode_prefixed_hex(&flow_hop0),
                None,
                2,
                Some(1),
            ),
            Err(ReceiptDecodeError::AuthenticationFailed)
        );

        // 5. Frozen 7862c498 reference parity (`abc-frozen-7862c498.json` `frozen.decode`, 35 envelopes):
        //    ["0x", "0x01", "0x08c379a0"] + for n in [0, 1, 31, 32, 33, 65, 257, 4096]:
        //    [valid, valid + "00", valid[..-2], wrongFlow].
        let diag_key = keccak256_raw(b"dry-run-diagnostic");
        let diag_key_hex = encode_prefixed_hex(&diag_key);
        let diag_pool = [0xcd_u8; 20];
        let diag_pool_hex = encode_prefixed_hex(&diag_pool);
        let diag_flow = keccak256_raw(b"frozen-7862c498-diag-flow-0");
        let wrong_flow = {
            let mut b = [0u8; 32];
            b[31] = 77;
            b
        };
        let diag_flows = vec![encode_prefixed_hex(&diag_flow)];

        let mut payloads: Vec<String> = vec!["0x".into(), "0x01".into(), "0x08c379a0".into()];
        let sizes = [0usize, 1, 31, 32, 33, 65, 257, 4096];
        for &n in &sizes {
            let reason_bytes = vec![0xfe_u8; n];
            let valid_hex = encode_prefixed_hex(&encode_authenticated_runtime_hop_failed(
                &diag_key,
                U256::ZERO,
                &diag_pool,
                &diag_flow,
                &reason_bytes,
            ));
            let wrong_hex = encode_prefixed_hex(&encode_authenticated_runtime_hop_failed(
                &diag_key,
                U256::ZERO,
                &diag_pool,
                &wrong_flow,
                &[0x12, 0x34],
            ));
            let extra_zero = format!("{valid_hex}00");
            let truncated = valid_hex[..valid_hex.len() - 2].to_string();
            payloads.push(valid_hex);
            payloads.push(extra_zero);
            payloads.push(truncated);
            payloads.push(wrong_hex);
        }
        assert_eq!(payloads.len(), 35);
        for (i, payload) in payloads.iter().enumerate() {
            let got = decode_startup_prefix_failure(payload, None, &diag_key_hex, &diag_flows, 0);
            if i >= 3 && (i - 3) % 4 == 0 {
                let n = sizes[(i - 3) / 4];
                assert_eq!(
                    got,
                    Some(StartupPrefixFailureDecoded {
                        hop: -1,
                        call_target: diag_pool_hex.clone(),
                        reason: encode_prefixed_hex(&vec![0xfe_u8; n]),
                    }),
                    "frozen.decode index {i} (size={n}) mismatch"
                );
            } else {
                assert_eq!(got, None, "frozen.decode index {i} must fail closed (None)");
            }
        }
    }
}
