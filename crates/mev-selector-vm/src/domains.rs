//! Supporting declarative domain runtimes:
//! - `curve_underlying` (`curve-underlying.ts`)
//! - `runtime_evidence` (`declarative-runtime-evidence.ts` w/ `alloy-dyn-abi` `eip712` + `secp256k1`)
//! - `claim_proof` (`declarative-claim-proof.ts`)
//! - `credit_domain` (`declarative-credit-domain.ts`)
//! - `funding_definition` (`selector-native-funding-definition.ts`)

#![forbid(unsafe_code)]

use crate::canonical_identity::{
    CanonicalVal, SelectorExecutionInstanceScope, SelectorExecutionResourceScope,
    SelectorImmutableParameter, hash_canonical, selector_execution_instance_key,
    selector_family_identity,
};
use crate::declarative_execution::{
    ZERO_ADDRESS, bytes_to_hex, compiled_call_signature, fast_lower_address, fast_same_address,
    hex_to_bytes_strict,
};
use crate::declarative_values::{
    DeclVal, checksum_address, decl_to_dyn_sol, validate_declarative_statements,
    validate_declarative_value,
};
use crate::read_flow::validate_declarative_read_flow;
use crate::request_program::{
    AdapterRequest, AdapterRequestBody, AdapterRequestResult, CallerRef, CanonicalSource,
    EffectObservationKind, FundedCallerOverrideIntent, ObservationAccount, RequestResultCompletion,
    SimulationCall, SimulationExecutionMode, SimulationRequest, TokenBalanceObservation,
};
use alloy_dyn_abi::eip712::TypedData;
use alloy_dyn_abi::{DynSolType, DynSolValue, FunctionExt, JsonAbiExt};
use alloy_json_abi::{Function as AbiFunction, Param};
use alloy_primitives::{Address, B256, U256, keccak256};
use indexmap::{IndexMap, IndexSet};
use num_bigint::{BigInt, Sign};
use secp256k1::{
    Message, Secp256k1,
    ecdsa::{RecoverableSignature, RecoveryId},
};

// ─── 1. Curve Underlying (`curve-underlying.ts`) ───────────────────────────

pub const CURVE_METAREGISTRY: &str = "0xF98B45FA17DE75FB1aD0e7aFD971b0ca00e379fC";
const CURVE_PROBE_AMOUNTS: [u128; 3] = [1, 1_000_000, 1_000_000_000_000_000_000];

/// Synchronous eth_call backend abstraction for Curve underlying resolution & probing.
pub trait CurveCallBackend {
    fn eth_call(&mut self, to: Address, data: &[u8]) -> Result<Vec<u8>, String>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CurveUnderlyingSource {
    MetaRegistryUnderlying,
    ProvisionalDirect,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CurveUnderlyingMetadata {
    pub coins: Vec<String>,
    pub source: CurveUnderlyingSource,
}

fn encode_addr_call(sig: &str, addr: Address) -> Result<Vec<u8>, String> {
    let func = AbiFunction::parse(sig).map_err(|e| format!("abi parse: {e}"))?;
    func.abi_encode_input(&[DynSolValue::Address(addr)])
        .map_err(|e| format!("abi encode: {e}"))
}

fn encode_int128_call(sig: &str, idx: i128) -> Result<Vec<u8>, String> {
    let func = AbiFunction::parse(sig).map_err(|e| format!("abi parse: {e}"))?;
    let val = alloy_primitives::I256::try_from(idx).map_err(|e| format!("i256: {e}"))?;
    func.abi_encode_input(&[DynSolValue::Int(val, 128)])
        .map_err(|e| format!("abi encode: {e}"))
}

pub fn encode_curve_get_dy_underlying(i: i128, j: i128, dx: U256) -> Result<Vec<u8>, String> {
    let func =
        AbiFunction::parse("function get_dy_underlying(int128,int128,uint256) view returns (uint256)")
            .map_err(|e| format!("abi parse: {e}"))?;
    let ii = alloy_primitives::I256::try_from(i).map_err(|e| format!("i256: {e}"))?;
    let jj = alloy_primitives::I256::try_from(j).map_err(|e| format!("i256: {e}"))?;
    func.abi_encode_input(&[
        DynSolValue::Int(ii, 128),
        DynSolValue::Int(jj, 128),
        DynSolValue::Uint(dx, 256),
    ])
    .map_err(|e| format!("abi encode: {e}"))
}

pub fn quote_curve_underlying_by_index<B: CurveCallBackend>(
    backend: &mut B,
    pool: Address,
    i: i128,
    j: i128,
    amount_in: U256,
) -> Result<U256, String> {
    let data = encode_curve_get_dy_underlying(i, j, amount_in)?;
    let raw = backend.eth_call(pool, &data)?;
    let func =
        AbiFunction::parse("function get_dy_underlying(int128,int128,uint256) view returns (uint256)")
            .map_err(|e| format!("abi parse: {e}"))?;
    let decoded = func
        .abi_decode_output(&raw)
        .map_err(|e| format!("abi decode: {e}"))?;
    match decoded.first() {
        Some(DynSolValue::Uint(v, _)) => Ok(*v),
        _ => Err("get_dy_underlying returned non-uint256".to_string()),
    }
}

pub fn probe_curve_underlying_quote<B: CurveCallBackend>(
    backend: &mut B,
    pool: Address,
    i: i128,
    j: i128,
) -> bool {
    for amt in CURVE_PROBE_AMOUNTS {
        if let Ok(out) = quote_curve_underlying_by_index(backend, pool, i, j, U256::from(amt))
            && !out.is_zero()
        {
            return true;
        }
    }
    false
}

/// Resolve underlying coins via Curve MetaRegistry (`get_registry_handlers_from_pool` +
/// `get_underlying_coins`), with optional direct `underlying_coins(int128)` provisional fallback.
pub fn resolve_curve_underlying_metadata<B: CurveCallBackend>(
    backend: &mut B,
    pool: Address,
    allow_direct_fallback: bool,
) -> Result<CurveUnderlyingMetadata, String> {
    let registry: Address = CURVE_METAREGISTRY
        .parse()
        .map_err(|e| format!("metaregistry parse: {e}"))?;
    let handlers_cd = encode_addr_call(
        "function get_registry_handlers_from_pool(address) view returns (address[10])",
        pool,
    )?;
    if let Ok(handlers_raw) = backend.eth_call(registry, &handlers_cd)
        && handlers_raw.len() >= 320
    {
        let has_handler = (0..10).any(|i| {
            let slice = &handlers_raw[i * 32 + 12..(i + 1) * 32];
            slice.iter().any(|&b| b != 0)
        });
        if has_handler {
            let coins_cd = encode_addr_call(
                "function get_underlying_coins(address) view returns (address[8])",
                pool,
            )?;
            if let Ok(coins_raw) = backend.eth_call(registry, &coins_cd)
                && coins_raw.len() >= 256
            {
                let mut coins = Vec::new();
                for i in 0..8 {
                    let addr = Address::from_slice(&coins_raw[i * 32 + 12..(i + 1) * 32]);
                    if addr.is_zero() {
                        break;
                    }
                    coins.push(checksum_address(&format!("{addr:#x}"))?);
                }
                if coins.len() >= 2 {
                    return Ok(CurveUnderlyingMetadata {
                        coins,
                        source: CurveUnderlyingSource::MetaRegistryUnderlying,
                    });
                }
            }
        }
    }

    if !allow_direct_fallback {
        return Err(format!(
            "CURVE_UNDERLYING_NOT_APPLICABLE: pool {pool:#x} not registered in Curve MetaRegistry"
        ));
    }
    let mut direct_coins = Vec::new();
    for i in 0..8i128 {
        let cd = encode_int128_call("function underlying_coins(int128) view returns (address)", i)?;
        let Ok(raw) = backend.eth_call(pool, &cd) else {
            break;
        };
        if raw.len() < 32 {
            break;
        }
        let addr = Address::from_slice(&raw[12..32]);
        if addr.is_zero() {
            break;
        }
        direct_coins.push(checksum_address(&format!("{addr:#x}"))?);
    }
    if direct_coins.len() >= 2 && probe_curve_underlying_quote(backend, pool, 0, 1) {
        return Ok(CurveUnderlyingMetadata {
            coins: direct_coins,
            source: CurveUnderlyingSource::ProvisionalDirect,
        });
    }
    Err(format!(
        "CURVE_UNDERLYING_NOT_APPLICABLE: pool {pool:#x} exposed no executable underlying domain"
    ))
}

// ─── 2. Signed Block Runtime Evidence w/ EIP-712 (`declarative-runtime-evidence.ts`) ──

/// Recover Ethereum signer address from an EIP-712 signing hash and a 65-byte ECDSA signature (`r||s||v`).
pub fn recover_ecdsa_signer(signing_hash: B256, signature_bytes: &[u8]) -> Result<Address, String> {
    if signature_bytes.len() != 65 {
        return Err(format!(
            "invalid ECDSA signature length: expected 65, got {}",
            signature_bytes.len()
        ));
    }
    let v = signature_bytes[64];
    let recid_i32 = match v {
        0 | 1 => i32::from(v),
        27 | 28 => i32::from(v - 27),
        _ => return Err(format!("invalid ECDSA recovery id v={v}")),
    };
    let recid = RecoveryId::try_from(recid_i32)
        .map_err(|e| format!("invalid recovery id: {e}"))?;
    let rec_sig = RecoverableSignature::from_compact(&signature_bytes[..64], recid)
        .map_err(|e| format!("invalid compact signature: {e}"))?;
    let secp = Secp256k1::new();
    let msg = Message::from_digest(signing_hash.0);
    let pubkey = secp
        .recover_ecdsa(msg, &rec_sig)
        .map_err(|e| format!("ecdsa recovery failed: {e}"))?;
    let uncompressed = pubkey.serialize_uncompressed();
    let hash = keccak256(&uncompressed[1..]);
    Ok(Address::from_slice(&hash[12..]))
}

/// Verify EIP-712 typed data JSON (`{ types, primaryType, domain, message }`) against an ECDSA signature,
/// returning the recovered checksummed EOA address (using `alloy_dyn_abi::eip712::TypedData` + `secp256k1`).
pub fn verify_eip712_typed_data(
    typed_data_json: &str,
    signature_hex: &str,
) -> Result<String, String> {
    let typed_data: TypedData = serde_json::from_str(typed_data_json)
        .map_err(|e| format!("invalid EIP-712 typed data: {e}"))?;
    let signing_hash = typed_data
        .eip712_signing_hash()
        .map_err(|e| format!("EIP-712 signing hash failed: {e}"))?;
    let sig_bytes = hex_to_bytes_strict(signature_hex)?;
    let recovered = recover_ecdsa_signer(signing_hash, &sig_bytes)?;
    checksum_address(&format!("{recovered:#x}"))
}

/// Extract matching calldata frames for a signed-block-evidence target & selector.
pub fn extract_signed_evidence_frames(
    data_hex: &str,
    target: &str,
    selector_hex: &str,
    pending: bool,
) -> Vec<String> {
    let Ok(_) = hex_to_bytes_strict(data_hex) else {
        return Vec::new();
    };
    let hex_low = data_hex.to_ascii_lowercase();
    let Ok(target_low) = fast_lower_address(target) else {
        return Vec::new();
    };
    let needle = &target_low[2..];
    let sel_low = selector_hex.to_ascii_lowercase();
    let sel_body = sel_low.strip_prefix("0x").unwrap_or(&sel_low);
    let mut frames = IndexSet::new();
    if hex_low.starts_with(&sel_low) {
        frames.insert(hex_low.clone());
    }
    if !pending {
        return frames.into_iter().collect();
    }
    let mut offset = 2usize;
    for _ in 0..8 {
        let Some(rel_at) = hex_low[offset..].find(needle) else {
            break;
        };
        let at = offset + rel_at;
        offset = at + 2;
        if !at.is_multiple_of(2) {
            continue;
        }
        let start = at + needle.len();
        if hex_low[start..].starts_with(sel_body) {
            frames.insert(format!("0x{}", &hex_low[start..]));
        }
        let payload_start = start + 6;
        if payload_start <= hex_low.len()
            && hex_low[payload_start..].starts_with(sel_body)
            && let Ok(length) = usize::from_str_radix(&hex_low[start..payload_start], 16)
            && length >= 4
            && payload_start + length * 2 <= hex_low.len()
        {
            frames.insert(format!(
                "0x{}",
                &hex_low[payload_start..payload_start + length * 2]
            ));
        }
    }
    frames.into_iter().collect()
}

/// Validate a `SignedBlockEvidence` module declaration (1:1 port of `validateSignedBlockEvidence`).
pub fn validate_signed_block_evidence(raw: &DeclVal) -> Result<(), String> {
    let Some(map) = raw.as_object() else {
        return Err("invalid signed evidence module".to_string());
    };
    let req = [
        "version",
        "kind",
        "observedId",
        "pendingId",
        "intakeTargets",
        "call",
        "proof",
        "authority",
    ];
    if map.len() != req.len() || req.iter().any(|k| !map.contains_key(*k)) {
        return Err("invalid signed evidence module".to_string());
    }
    if !matches!(map.get("version"), Some(DeclVal::Number(n)) if *n == 1.0)
        || ["kind", "observedId", "pendingId"].iter().any(|k| {
            map.get(*k)
                .and_then(DeclVal::as_str)
                .is_none_or(|s| s.trim().is_empty())
        })
    {
        return Err("invalid signed evidence identifiers".to_string());
    }
    let Some(targets) = map["intakeTargets"].as_array() else {
        return Err("invalid signed evidence intake targets".to_string());
    };
    if targets.is_empty() || targets.len() > 32 {
        return Err("invalid signed evidence intake targets".to_string());
    }
    for t in targets {
        let s = t
            .as_str()
            .ok_or_else(|| "invalid signed evidence intake targets".to_string())?;
        checksum_address(s)?;
    }
    let Some(call_m) = map["call"].as_object() else {
        return Err("invalid signed evidence call".to_string());
    };
    let call_req = [
        "target",
        "signature",
        "where",
        "pendingWhere",
        "items",
        "instance",
    ];
    if call_m.len() != call_req.len() || call_req.iter().any(|k| !call_m.contains_key(*k)) {
        return Err("invalid signed evidence call".to_string());
    }
    checksum_address(
        call_m["target"]
            .as_str()
            .ok_or_else(|| "invalid signed evidence call".to_string())?,
    )?;
    let sig = call_m["signature"]
        .as_str()
        .ok_or_else(|| "invalid signed evidence ABI".to_string())?;
    compiled_call_signature(sig).map_err(|_| "invalid signed evidence ABI".to_string())?;

    let Some(proof_m) = map["proof"].as_object() else {
        return Err("invalid signed evidence proof".to_string());
    };
    let proof_req = [
        "domain",
        "types",
        "message",
        "block",
        "payload",
        "signer",
        "signature",
        "tupleType",
    ];
    if proof_m.len() != proof_req.len() || proof_req.iter().any(|k| !proof_m.contains_key(*k)) {
        return Err("invalid signed evidence proof".to_string());
    }
    let tuple_type = proof_m["tupleType"]
        .as_str()
        .ok_or_else(|| "signed evidence requires a tuple array".to_string())?;
    if !tuple_type.starts_with("tuple(") || !tuple_type.ends_with(")[]") {
        return Err("signed evidence requires a tuple array".to_string());
    }
    let Some(domain) = proof_m["domain"].as_object() else {
        return Err("invalid typed-data domain".to_string());
    };
    if domain
        .get("name")
        .and_then(DeclVal::as_str)
        .is_none_or(|s| s.is_empty())
        || domain.get("version").and_then(DeclVal::as_str).is_none()
        || !matches!(
            domain.get("chainId"),
            Some(DeclVal::Number(n)) if n.is_finite() && n.fract() == 0.0 && *n > 0.0
        )
    {
        return Err("invalid typed-data domain".to_string());
    }
    checksum_address(
        domain
            .get("verifyingContract")
            .and_then(DeclVal::as_str)
            .ok_or_else(|| "invalid typed-data domain".to_string())?,
    )?;
    for node in [
        &call_m["where"],
        &call_m["pendingWhere"],
        &call_m["items"],
        &call_m["instance"],
        &proof_m["message"],
        &proof_m["block"],
        &proof_m["payload"],
        &proof_m["signer"],
        &proof_m["signature"],
    ] {
        validate_declarative_value(node, "signedEvidence")?;
    }
    validate_declarative_read_flow(&map["authority"])?;
    Ok(())
}

// ─── 3. Declarative Claim Proof (`declarative-claim-proof.ts`) ─────────────

#[derive(Debug, Clone)]
pub struct ClaimProofRequestInput {
    pub id: String,
    pub target: String,
    pub token_out: String,
    pub other_tokens: Vec<String>,
    pub calldata: String,
    pub execution_mode: String,
    pub executor_target: Option<String>,
}

/// Build a zero-input `effect-delta-simulation` claim proof request (1:1 port of `buildDeclarativeClaimProofRequest`).
pub fn build_declarative_claim_proof_request(
    input: &ClaimProofRequestInput,
) -> Result<AdapterRequest, String> {
    if input.id.trim().is_empty() {
        return Err("claim proof gate: request id must be non-empty".to_string());
    }
    let target = fast_lower_address(&input.target)?;
    if target == ZERO_ADDRESS {
        return Err("claim proof gate: target cannot be zero address".to_string());
    }
    let token_out = fast_lower_address(&input.token_out)?;
    let cd_bytes = hex_to_bytes_strict(&input.calldata)
        .map_err(|_| "claim proof gate: calldata must be valid hex with selector".to_string())?;
    if cd_bytes.len() < 4 {
        return Err("claim proof gate: calldata must be valid hex with selector".to_string());
    }
    let mode = if input.execution_mode.is_empty() {
        SimulationExecutionMode::ImpersonatedCallFrame
    } else {
        SimulationExecutionMode::parse(&input.execution_mode, &input.id)?
    };
    let call_to = if mode == SimulationExecutionMode::ExecutorProgram {
        fast_lower_address(input.executor_target.as_deref().unwrap_or(""))?
    } else {
        target
    };
    let mut unique_tokens = IndexSet::new();
    for tok in std::iter::once(&token_out).chain(input.other_tokens.iter()) {
        let low = fast_lower_address(tok)?;
        if low != ZERO_ADDRESS {
            unique_tokens.insert(low);
        }
    }
    let observe_token_balances: Vec<TokenBalanceObservation> = unique_tokens
        .into_iter()
        .map(|token| TokenBalanceObservation {
            token,
            account: ObservationAccount::Caller(CallerRef::Executor),
        })
        .collect();

    Ok(AdapterRequest {
        id: input.id.clone(),
        required: None,
        body: AdapterRequestBody::Simulation(Box::new(SimulationRequest {
            is_effect_delta: true,
            call: SimulationCall {
                caller: CallerRef::Executor,
                execution_mode: Some(mode),
                to: call_to,
                data: input.calldata.to_ascii_lowercase(),
            },
            override_intent: FundedCallerOverrideIntent {
                caller: CallerRef::Executor,
                token_balances: Some(Vec::new()),
                native_balance_wei: None,
            },
            pre_calls: None,
            observe_token_balances: Some(observe_token_balances),
            observe_total_supplies: Some(Vec::new()),
            observe: vec![
                EffectObservationKind::ReturnData,
                EffectObservationKind::RevertData,
                EffectObservationKind::TokenDelta,
                EffectObservationKind::NativeDelta,
            ],
            execution_asset_boundary: None,
        })),
    })
}

/// Verify a zero-input claim proof simulation result (1:1 port of `verifyDeclarativeClaimProof`).
#[allow(clippy::too_many_arguments)]
pub fn verify_declarative_claim_proof(
    request: &AdapterRequest,
    result: &AdapterRequestResult,
    source: &CanonicalSource,
    token_out: &str,
    other_tokens: &[String],
    executor: &str,
    quoted_surplus: &BigInt,
    rounding_raw_units: &BigInt,
    allow_sibling_positive_inflow: bool,
) -> Result<(), String> {
    let AdapterRequestBody::Simulation(sim_req) = &request.body else {
        return Err("claim proof gate: expected effect-delta simulation request".to_string());
    };
    let (res_id, res_source, res_completion, res_effects) = match result {
        AdapterRequestResult::Ok {
            id,
            source: src,
            completion,
            effects,
            ..
        } => (id, src, *completion, effects.as_ref()),
        AdapterRequestResult::Failed { .. } => {
            return Err(
                "claim proof gate: claim proof requires returned simulation result".to_string(),
            );
        }
    };
    if res_source != source {
        return Err("claim proof gate: source mismatch".to_string());
    }
    if quoted_surplus.sign() != Sign::Plus {
        return Err("claim proof gate: claim proof requires positive quoted surplus".to_string());
    }
    if rounding_raw_units.sign() == Sign::Minus {
        return Err("claim proof gate: rounding_raw_units cannot be negative".to_string());
    }
    if &request.id != res_id {
        return Err("claim proof gate: claim proof request/result id mismatch".to_string());
    }
    if res_completion != RequestResultCompletion::Returned {
        return Err("claim proof gate: claim proof requires returned simulation result".to_string());
    }
    if sim_req.pre_calls.as_ref().is_some_and(|p| !p.is_empty()) {
        return Err("claim proof gate: claim proof forbids preCalls".to_string());
    }
    if sim_req
        .override_intent
        .token_balances
        .as_ref()
        .is_some_and(|tb| !tb.is_empty())
        || sim_req.override_intent.native_balance_wei.is_some()
    {
        return Err(
            "claim proof gate: claim proof requires zero seeded input overrides".to_string(),
        );
    }
    let actor_low = fast_lower_address(executor)?;
    let out_low = fast_lower_address(token_out)?;
    let effects = res_effects.ok_or_else(|| "claim proof gate: missing effects".to_string())?;
    let token_deltas = effects.require_token_deltas()?;

    let mut other_set = IndexSet::new();
    for tok in other_tokens {
        let low = fast_lower_address(tok)?;
        if low != out_low && low != ZERO_ADDRESS {
            other_set.insert(low);
        }
    }

    let matches_with_rounding = |actual: &BigInt, expected: &BigInt| -> bool {
        let diff = if actual >= expected {
            actual - expected
        } else {
            expected - actual
        };
        &diff <= rounding_raw_units
    };

    if out_low != ZERO_ADDRESS {
        let mut out_rows = Vec::new();
        for row in token_deltas {
            let rt = fast_lower_address(&row.token)?;
            let ra = fast_lower_address(&row.account)?;
            if rt == out_low && ra == actor_low {
                out_rows.push(&row.delta);
            }
        }
        if out_rows.len() != 1
            || out_rows[0].sign() != Sign::Plus
            || !matches_with_rounding(out_rows[0], quoted_surplus)
        {
            return Err("claim proof gate: claim proof output delta mismatch".to_string());
        }
    }
    for row in token_deltas {
        let rt = fast_lower_address(&row.token)?;
        let ra = fast_lower_address(&row.account)?;
        let d = &row.delta;
        if rt == out_low && ra == actor_low {
            continue;
        }
        if allow_sibling_positive_inflow
            && ra == actor_low
            && other_set.contains(&rt)
            && *d >= BigInt::from(0u8)
        {
            continue;
        }
        if *d != BigInt::from(0u8) {
            return Err(format!(
                "claim proof gate: claim proof forbids side-effect delta on token {rt} ({d})"
            ));
        }
    }
    if out_low == ZERO_ADDRESS {
        // P0-19: Native ETH claims MUST explicitly observe and prove an actual matching
        // positive native ETH delta for the executor — NEVER pass when `native_deltas` is None!
        if !sim_req.observe.contains(&EffectObservationKind::NativeDelta) {
            return Err(
                "claim proof gate: native ETH claim proof request must observe native-delta"
                    .to_string(),
            );
        }
        let native_deltas = effects.require_native_deltas()?;
        let mut nat_rows = Vec::new();
        for row in native_deltas {
            let ra = fast_lower_address(&row.account)?;
            if ra == actor_low {
                nat_rows.push(&row.delta);
            } else if row.delta != BigInt::from(0u8) {
                return Err(
                    "claim proof gate: claim proof forbids unexpected native ETH side effect"
                        .to_string(),
                );
            }
        }
        if nat_rows.len() != 1
            || nat_rows[0].sign() != Sign::Plus
            || !matches_with_rounding(nat_rows[0], quoted_surplus)
        {
            return Err("claim proof gate: native claim proof output delta mismatch".to_string());
        }
    } else if let Some(ref native_deltas) = effects.native_deltas {
        for row in native_deltas {
            let ra = fast_lower_address(&row.account)?;
            let d = &row.delta;
            if ra == actor_low {
                if *d > BigInt::from(0u8) {
                    return Err(
                        "claim proof gate: claim proof forbids positive native ETH side effect"
                            .to_string(),
                    );
                }
            } else if *d != BigInt::from(0u8) {
                return Err(
                    "claim proof gate: claim proof forbids unexpected native ETH side effect"
                        .to_string(),
                );
            }
        }
    }
    Ok(())
}

// ─── 4. Declarative Credit Domain (`declarative-credit-domain.ts`) ─────────

pub const CREDIT_FIXED_DEBT_BPS: u64 = 9990;
const CREDIT_ISSUER_MAX_READ_STEPS: usize = 5;

fn abi_param_at_path<'a>(params: &'a [Param], path: &[usize]) -> Option<&'a Param> {
    let first = *path.first()?;
    let mut cur = params.get(first)?;
    for &idx in &path[1..] {
        if cur.ty == "tuple" {
            cur = cur.components.get(idx)?;
        } else {
            return None;
        }
    }
    Some(cur)
}

fn validate_credit_path(
    params: &[Param],
    raw_path: &DeclVal,
    kind: &str,
) -> Result<Vec<usize>, String> {
    let Some(arr) = raw_path.as_array() else {
        return Err("Credit proof requires bounded ABI paths".to_string());
    };
    if arr.is_empty() || arr.len() > 16 {
        return Err("Credit proof requires bounded ABI paths".to_string());
    }
    let mut path = Vec::with_capacity(arr.len());
    for item in arr {
        let DeclVal::Number(n) = item else {
            return Err("Credit proof requires bounded ABI paths".to_string());
        };
        if !n.is_finite() || n.fract() != 0.0 || *n < 0.0 {
            return Err("Credit proof requires bounded ABI paths".to_string());
        }
        path.push(*n as usize);
    }
    let Some(param) = abi_param_at_path(params, &path) else {
        return Err("Credit proof ABI field type mismatch".to_string());
    };
    let ty = param.selector_type();
    let ok = match kind {
        "address" => ty == "address",
        "position" => ty.starts_with("uint"),
        "amount" => ty.starts_with("uint") || ty.starts_with("int"),
        _ => false,
    };
    if !ok {
        return Err("Credit proof ABI field type mismatch".to_string());
    }
    Ok(path)
}

/// Validate a `DeclarativeCreditDomain` declaration (1:1 port of `validateDeclarativeCreditDomain`).
pub fn validate_declarative_credit_domain(raw: &DeclVal) -> Result<(), String> {
    validate_declarative_value(raw, "creditDomain")?;
    let Some(d) = raw.as_object() else {
        return Err("invalid Credit declaration shape".to_string());
    };
    if d.len() != 4
        || !d.contains_key("version")
        || !d.contains_key("activeBehaviorProof")
        || !d.contains_key("position")
        || !d.contains_key("risk")
    {
        return Err("invalid Credit declaration shape".to_string());
    }
    let Some(pos) = d["position"].as_object() else {
        return Err("invalid Credit declaration shape".to_string());
    };
    let Some(risk) = d["risk"].as_object() else {
        return Err("invalid Credit declaration shape".to_string());
    };
    if !matches!(d.get("version"), Some(DeclVal::Number(n)) if *n == 1.0)
        || d["activeBehaviorProof"].as_str() != Some("required")
        || pos.get("lifecycle").and_then(DeclVal::as_str) != Some("standing-position")
        || pos.get("finalSafety").and_then(DeclVal::as_str)
            != Some("position-and-repayment-required")
        || risk.get("blocksPrefixInversion") != Some(&DeclVal::Bool(true))
    {
        return Err("Credit lifecycle and final safety are mandatory".to_string());
    }
    let Some(candidates) = risk
        .get("debtBpsCandidates")
        .and_then(DeclVal::as_array)
    else {
        return Err("Credit debt candidates must be strictly increasing positive basis points".to_string());
    };
    if candidates.is_empty() || candidates.len() > 10000 {
        return Err("Credit debt candidates must be strictly increasing positive basis points".to_string());
    }
    let mut prev = 0u64;
    for c in candidates {
        let s = c.as_str().ok_or_else(|| {
            "Credit debt candidates must be strictly increasing positive basis points".to_string()
        })?;
        let n = s.parse::<u64>().map_err(|_| {
            "Credit debt candidates must be strictly increasing positive basis points".to_string()
        })?;
        if n == 0 || n > 10000 || n <= prev {
            return Err(
                "Credit debt candidates must be strictly increasing positive basis points"
                    .to_string(),
            );
        }
        prev = n;
    }
    let flow = validate_declarative_read_flow(
        risk.get("evidence")
            .ok_or_else(|| "invalid Credit declaration shape".to_string())?,
    )?;
    if flow.steps.len() > CREDIT_ISSUER_MAX_READ_STEPS {
        return Err("Credit evidence exceeds the current issuer read-round budget".to_string());
    }
    let Some(proof) = risk.get("proof").and_then(DeclVal::as_object) else {
        return Err("unsupported Credit proof profile or step".to_string());
    };
    let profile = proof.get("profile").and_then(DeclVal::as_str).unwrap_or("");
    let sig = proof
        .get("signature")
        .and_then(DeclVal::as_str)
        .ok_or_else(|| "unsupported Credit proof profile or step".to_string())?;
    let step_name = proof.get("step").and_then(DeclVal::as_str).unwrap_or("");
    if !flow.steps.iter().any(|s| s.id == step_name) {
        return Err("unsupported Credit proof profile or step".to_string());
    }
    let compiled = compiled_call_signature(sig)?;
    let call_m = proof
        .get("call")
        .and_then(DeclVal::as_object)
        .ok_or_else(|| "invalid Credit declaration shape".to_string())?;
    match profile {
        "new-position-return-and-effects-v1" => {
            let ret_m = proof
                .get("returns")
                .and_then(DeclVal::as_object)
                .ok_or_else(|| "invalid Credit declaration shape".to_string())?;
            validate_credit_path(&compiled.function.inputs, &call_m["position"], "position")?;
            validate_credit_path(&compiled.function.inputs, &call_m["collateral"], "amount")?;
            validate_credit_path(&compiled.function.inputs, &call_m["debt"], "amount")?;
            validate_credit_path(&compiled.function.inputs, &call_m["recipient"], "address")?;
            validate_credit_path(&compiled.function.outputs, &ret_m["position"], "position")?;
            validate_credit_path(&compiled.function.outputs, &ret_m["collateral"], "amount")?;
            validate_credit_path(&compiled.function.outputs, &ret_m["debt"], "amount")?;
        }
        "standing-borrow-effects-v1" => {
            let has_debt = call_m.contains_key("debt");
            let has_cands = call_m.contains_key("debtCandidates");
            if has_debt == has_cands {
                return Err("standing Credit proof requires debt or debtCandidates".to_string());
            }
            if let Some(dp) = call_m.get("debt") {
                validate_credit_path(&compiled.function.inputs, dp, "amount")?;
            }
            if let Some(dcs) = call_m.get("debtCandidates").and_then(DeclVal::as_array) {
                for dc in dcs {
                    validate_credit_path(&compiled.function.inputs, dc, "amount")?;
                }
            }
            if let Some(pp) = call_m.get("position") {
                validate_credit_path(&compiled.function.inputs, pp, "position")?;
            }
            if let Some(rp) = call_m.get("recipient") {
                validate_credit_path(&compiled.function.inputs, rp, "address")?;
            }
            if let Some(ob) = call_m.get("onBehalf") {
                validate_credit_path(&compiled.function.inputs, ob, "address")?;
            }
        }
        _ => return Err("unsupported Credit proof profile or step".to_string()),
    }
    let Some(quote_m) = risk.get("quote").and_then(DeclVal::as_object) else {
        return Err("invalid Credit declaration shape".to_string());
    };
    if let Some(ic) = risk.get("inputChecks").and_then(DeclVal::as_array) {
        validate_declarative_statements(ic)?;
    }
    let Some(qc) = quote_m.get("checks").and_then(DeclVal::as_array) else {
        return Err("Credit quote must declare its risk-model checks".to_string());
    };
    validate_declarative_statements(qc)?;
    if qc.is_empty() {
        return Err("Credit quote must declare its risk-model checks".to_string());
    }
    Ok(())
}

// ─── 5. Selector-Native Funding Definition (`selector-native-funding-definition.ts`) ──

#[derive(Debug, Clone)]
pub struct SelectorFundingParameter {
    pub path: Vec<usize>,
    pub role: String,
}

#[derive(Debug, Clone)]
pub struct SelectorFundingRead {
    pub target: DeclVal,
    pub signature: String,
    pub args: Vec<DeclVal>,
    pub result_index: usize,
}

#[derive(Debug, Clone)]
pub struct SelectorNativeFundingDef {
    pub selector: String,
    pub signature: String,
    pub family_id: String,
    pub parameters: Vec<SelectorFundingParameter>,
    pub callback_signature: String,
    pub callback_data_argument: usize,
    pub repayment_mode: String,
    pub liquidity_read: SelectorFundingRead,
}

/// Parse & validate a `domain: "funding"` `selector-<hex>.json` definition.
pub fn parse_selector_native_funding_definition(
    raw: &DeclVal,
) -> Result<SelectorNativeFundingDef, String> {
    let Some(map) = raw.as_object() else {
        return Err("selector funding: definition fields".to_string());
    };
    if map.get("domain").and_then(DeclVal::as_str) != Some("funding") {
        return Err("selector funding: v2 format/domain required".to_string());
    }
    let selector = map
        .get("selector")
        .and_then(DeclVal::as_str)
        .ok_or_else(|| "selector funding: missing selector".to_string())?;
    let signature = map
        .get("signature")
        .and_then(DeclVal::as_str)
        .ok_or_else(|| "selector funding: missing signature".to_string())?;
    let ident = selector_family_identity(signature, Some(selector))?;
    let raw_params = map
        .get("parameters")
        .and_then(DeclVal::as_array)
        .ok_or_else(|| "selector funding: parameter roles required".to_string())?;
    let mut parameters = Vec::with_capacity(raw_params.len());
    for p in raw_params {
        let pm = p
            .as_object()
            .ok_or_else(|| "selector funding: parameter fields".to_string())?;
        let role = pm
            .get("role")
            .and_then(DeclVal::as_str)
            .ok_or_else(|| "selector funding: parameter role".to_string())?
            .to_string();
        let path_arr = pm
            .get("path")
            .and_then(DeclVal::as_array)
            .ok_or_else(|| "selector funding: ABI path".to_string())?;
        let mut path = Vec::with_capacity(path_arr.len());
        for idx_v in path_arr {
            let DeclVal::Number(n) = idx_v else {
                return Err("selector funding: ABI path".to_string());
            };
            path.push(*n as usize);
        }
        parameters.push(SelectorFundingParameter { path, role });
    }
    let exec = map
        .get("execution")
        .and_then(DeclVal::as_object)
        .ok_or_else(|| "selector funding: execution fields".to_string())?;
    let cb = exec
        .get("callback")
        .and_then(DeclVal::as_object)
        .ok_or_else(|| "selector funding: callback fields".to_string())?;
    let cb_sig = cb
        .get("signature")
        .and_then(DeclVal::as_str)
        .ok_or_else(|| "selector funding: callback ABI".to_string())?
        .to_string();
    let cb_da = match cb.get("dataArgument") {
        Some(DeclVal::Number(n)) if n.is_finite() && n.fract() == 0.0 && *n >= 0.0 => *n as usize,
        _ => return Err("selector funding: callback ABI/payload".to_string()),
    };
    let repayment_mode = exec
        .get("repayment")
        .and_then(DeclVal::as_object)
        .and_then(|r| r.get("mode"))
        .and_then(DeclVal::as_str)
        .ok_or_else(|| "selector funding: repayment mode".to_string())?
        .to_string();
    let funding = map
        .get("funding")
        .and_then(DeclVal::as_object)
        .ok_or_else(|| "selector funding: funding fields".to_string())?;
    let liq = funding
        .get("liquidity")
        .and_then(DeclVal::as_object)
        .ok_or_else(|| "selector funding: liquidity fields".to_string())?;
    let liq_sig = liq
        .get("signature")
        .and_then(DeclVal::as_str)
        .ok_or_else(|| "selector funding: liquidity signature".to_string())?
        .to_string();
    let liq_args = liq
        .get("args")
        .and_then(DeclVal::as_array)
        .ok_or_else(|| "selector funding: liquidity args".to_string())?
        .to_vec();
    let liq_res = match liq.get("result") {
        Some(DeclVal::Number(n)) if n.is_finite() && n.fract() == 0.0 && *n >= 0.0 => *n as usize,
        _ => return Err("selector funding: liquidity result".to_string()),
    };
    Ok(SelectorNativeFundingDef {
        selector: ident.selector,
        signature: ident.signature,
        family_id: ident.family_id,
        parameters,
        callback_signature: cb_sig,
        callback_data_argument: cb_da,
        repayment_mode,
        liquidity_read: SelectorFundingRead {
            target: liq.get("target").cloned().unwrap_or(DeclVal::Undefined),
            signature: liq_sig,
            args: liq_args,
            result_index: liq_res,
        },
    })
}

fn resolve_funding_value(
    v: &DeclVal,
    env: &IndexMap<String, DeclVal>,
) -> Result<DeclVal, String> {
    if let Some(arr) = v.as_array() {
        let mut out = Vec::with_capacity(arr.len());
        for item in arr {
            out.push(resolve_funding_value(item, env)?);
        }
        return Ok(DeclVal::Array(out));
    }
    let Some(s) = v.as_str() else {
        return Ok(v.clone());
    };
    let Some(rest) = s.strip_prefix('$') else {
        return Ok(v.clone());
    };
    let mut parts = rest.split('.');
    let root = parts
        .next()
        .ok_or_else(|| format!("selector funding: unbound {s}"))?;
    let mut cur = env
        .get(root)
        .ok_or_else(|| format!("selector funding: unbound {s}"))?;
    for seg in parts {
        if let Some(obj) = cur.as_object() {
            cur = obj
                .get(seg)
                .ok_or_else(|| format!("selector funding: unbound {s}"))?;
        } else if let Some(arr) = cur.as_array() {
            let idx = seg
                .parse::<usize>()
                .map_err(|_| format!("selector funding: unbound {s}"))?;
            cur = arr
                .get(idx)
                .ok_or_else(|| format!("selector funding: unbound {s}"))?;
        } else {
            return Err(format!("selector funding: unbound {s}"));
        }
    }
    Ok(cur.clone())
}

/// Encode a funding liquidity/fee read call (`selectorFundingReadCall`).
pub fn encode_selector_funding_read_call(
    read: &SelectorFundingRead,
    env: &IndexMap<String, DeclVal>,
) -> Result<(String, String), String> {
    let sig = if read.signature.trim_start().starts_with("function ") {
        read.signature.clone()
    } else {
        format!("function {}", read.signature.trim())
    };
    let compiled = compiled_call_signature(&sig)?;
    let to_val = resolve_funding_value(&read.target, env)?;
    let to = checksum_address(
        to_val
            .as_str()
            .ok_or_else(|| "selector funding: invalid target".to_string())?,
    )?;
    let mut dyn_args = Vec::with_capacity(read.args.len());
    for (p, arg_tpl) in compiled.function.inputs.iter().zip(read.args.iter()) {
        let resolved = resolve_funding_value(arg_tpl, env)?;
        let dty = DynSolType::parse(&p.selector_type())
            .map_err(|e| format!("selector funding: abi type error: {e}"))?;
        dyn_args.push(decl_to_dyn_sol(&dty, &resolved)?);
    }
    let data = compiled
        .function
        .abi_encode_input(&dyn_args)
        .map_err(|e| format!("selector funding: abi encode error: {e}"))?;
    Ok((to, bytes_to_hex(&data)))
}

/// Encode a flash-loan funding call using `definition.parameters` roles (`encodeSelectorFundingCallData`).
pub fn encode_selector_funding_calldata(
    def: &SelectorNativeFundingDef,
    env: &IndexMap<String, DeclVal>,
) -> Result<String, String> {
    let sig = if def.signature.trim_start().starts_with("function ") {
        def.signature.clone()
    } else {
        format!("function {}", def.signature.trim())
    };
    let compiled = compiled_call_signature(&sig)?;
    let mut args: Vec<DeclVal> = match env.get("args").and_then(DeclVal::as_array) {
        Some(existing) => existing.to_vec(),
        None => vec![DeclVal::Null; compiled.function.inputs.len()],
    };
    for param in &def.parameters {
        if param.role == "bound" {
            continue;
        }
        let ref_name = if param.role == "recipient" {
            "$executor".to_string()
        } else {
            format!("${}", param.role)
        };
        let raw_val = resolve_funding_value(&DeclVal::String(ref_name), env)?;
        let is_array = param
            .path
            .first()
            .and_then(|&i| compiled.function.inputs.get(i))
            .is_some_and(|p| p.ty.ends_with(']'));
        let replacement = if is_array {
            DeclVal::Array(vec![raw_val])
        } else {
            raw_val
        };
        if param.path.len() == 1 {
            let idx = param.path[0];
            if idx >= args.len() {
                return Err("selector funding: parameter path out of bounds".to_string());
            }
            args[idx] = replacement;
        } else {
            // Nested tuple/array mutation
            let mut cur = args
                .get_mut(param.path[0])
                .ok_or_else(|| "selector funding: bound tuple/array argument missing".to_string())?;
            for &idx in &param.path[1..param.path.len() - 1] {
                let DeclVal::Array(arr) = cur else {
                    return Err("selector funding: bound tuple/array argument missing".to_string());
                };
                cur = arr
                    .get_mut(idx)
                    .ok_or_else(|| "selector funding: bound tuple/array argument missing".to_string())?;
            }
            let last = *param.path.last().ok_or_else(|| "empty path".to_string())?;
            let DeclVal::Array(arr) = cur else {
                return Err("selector funding: bound tuple/array argument missing".to_string());
            };
            if last >= arr.len() {
                return Err("selector funding: bound tuple/array argument missing".to_string());
            }
            arr[last] = replacement;
        }
    }
    let mut dyn_args = Vec::with_capacity(compiled.function.inputs.len());
    for (p, v) in compiled.function.inputs.iter().zip(args.iter()) {
        let dty = DynSolType::parse(&p.selector_type())
            .map_err(|e| format!("selector funding: abi type error: {e}"))?;
        dyn_args.push(decl_to_dyn_sol(&dty, v)?);
    }
    let encoded = compiled
        .function
        .abi_encode_input(&dyn_args)
        .map_err(|e| format!("selector funding: abi encode error: {e}"))?;
    Ok(bytes_to_hex(&encoded))
}

/// Compute `selectorFundingInstanceKey`.
pub fn selector_funding_instance_key(
    chain_id: i64,
    signature: &str,
    selector: &str,
    provider: &str,
    pool_id: Option<&str>,
    pool_namespace: Option<&str>,
    immutable_parameters: Vec<SelectorImmutableParameter>,
) -> Result<String, String> {
    let ident = selector_family_identity(signature, Some(selector))?;
    selector_execution_instance_key(&SelectorExecutionInstanceScope {
        resource: SelectorExecutionResourceScope {
            chain_id,
            target: provider.to_string(),
            pool_id: pool_id.map(|s| s.to_string()),
            pool_namespace: pool_namespace.map(|s| s.to_string()),
        },
        family_id: ident.family_id,
        immutable_parameters,
    })
}

/// Compute canonical hash of any `CanonicalVal` (re-exported convenience for evidence verification).
pub fn compute_evidence_hash(value: &CanonicalVal) -> Result<String, String> {
    Ok(format!("0x{}", hash_canonical(value)?))
}

/// Compare two addresses case-insensitively after EIP-55 validation.
pub fn same_checksum_address(a: &str, b: &str) -> Result<bool, String> {
    fast_same_address(a, b)
}
