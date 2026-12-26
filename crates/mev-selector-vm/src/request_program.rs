//! Zero-JSON strongly-typed core for `adapter-request-program.ts` (RequestProgram IR
//! validation, requirement completion, static-evidence reuse policy, and canonical
//! request/result fingerprinting).

#![forbid(unsafe_code)]

use alloy_primitives::Address;
use indexmap::{IndexMap, IndexSet};
use num_bigint::BigInt;
use sha2::{Digest, Sha256};

const WETH_LOWER: &str = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const ZERO_ADDR_LOWER: &str = "0x0000000000000000000000000000000000000000";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AdapterTransport {
    EthCall,
    GetCode,
    GetStorage,
    StateOverrideSimulation,
    EffectDeltaSimulation,
}

impl AdapterTransport {
    pub fn parse(s: &str) -> Result<Self, String> {
        match s {
            "eth-call" => Ok(Self::EthCall),
            "get-code" => Ok(Self::GetCode),
            "get-storage" => Ok(Self::GetStorage),
            "state-override-simulation" => Ok(Self::StateOverrideSimulation),
            "effect-delta-simulation" => Ok(Self::EffectDeltaSimulation),
            other => Err(format!(
                "unsupported request requirements transport: {other}"
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::EthCall => "eth-call",
            Self::GetCode => "get-code",
            Self::GetStorage => "get-storage",
            Self::StateOverrideSimulation => "state-override-simulation",
            Self::EffectDeltaSimulation => "effect-delta-simulation",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum EthCallCompletion {
    ReturnData,
    ReturnOrRevertData,
}

impl EthCallCompletion {
    pub fn parse(s: &str) -> Result<Self, String> {
        match s {
            "return-data" => Ok(Self::ReturnData),
            "return-or-revert-data" => Ok(Self::ReturnOrRevertData),
            other => Err(format!(
                "unsupported request completion requirement: {other}"
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::ReturnData => "return-data",
            Self::ReturnOrRevertData => "return-or-revert-data",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum EffectObservationKind {
    ReturnData,
    RevertData,
    Logs,
    Trace,
    TokenDelta,
    NativeDelta,
    TotalSupplyDelta,
}

impl EffectObservationKind {
    pub fn parse(s: &str) -> Result<Self, String> {
        match s {
            "return-data" => Ok(Self::ReturnData),
            "revert-data" => Ok(Self::RevertData),
            "logs" => Ok(Self::Logs),
            "trace" => Ok(Self::Trace),
            "token-delta" => Ok(Self::TokenDelta),
            "native-delta" => Ok(Self::NativeDelta),
            "total-supply-delta" => Ok(Self::TotalSupplyDelta),
            other => Err(format!("unsupported request effect requirement: {other}")),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::ReturnData => "return-data",
            Self::RevertData => "revert-data",
            Self::Logs => "logs",
            Self::Trace => "trace",
            Self::TokenDelta => "token-delta",
            Self::NativeDelta => "native-delta",
            Self::TotalSupplyDelta => "total-supply-delta",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CallerKind {
    None,
    Executor,
    TransactionOrigin,
    ObservedSender,
    VerifiedActor,
}

impl CallerKind {
    pub fn parse(s: &str) -> Result<Self, String> {
        match s {
            "none" => Ok(Self::None),
            "executor" => Ok(Self::Executor),
            "transaction-origin" => Ok(Self::TransactionOrigin),
            "observed-sender" => Ok(Self::ObservedSender),
            "verified-actor" => Ok(Self::VerifiedActor),
            other => Err(format!("unsupported request caller requirement: {other}")),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Executor => "executor",
            Self::TransactionOrigin => "transaction-origin",
            Self::ObservedSender => "observed-sender",
            Self::VerifiedActor => "verified-actor",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum CallerRef {
    None,
    Executor,
    TransactionOrigin,
    ObservedSender,
    VerifiedActor { evidence_id: String },
}

impl CallerRef {
    pub fn kind(&self) -> CallerKind {
        match self {
            Self::None => CallerKind::None,
            Self::Executor => CallerKind::Executor,
            Self::TransactionOrigin => CallerKind::TransactionOrigin,
            Self::ObservedSender => CallerKind::ObservedSender,
            Self::VerifiedActor { .. } => CallerKind::VerifiedActor,
        }
    }

    pub fn validate(&self) -> Result<(), String> {
        if let Self::VerifiedActor { evidence_id } = self
            && (evidence_id.is_empty() || evidence_id.trim() != evidence_id)
        {
            return Err(
                "verified actor caller evidenceId must be non-empty and canonical".to_string(),
            );
        }
        Ok(())
    }

    fn key(&self) -> String {
        match self {
            Self::VerifiedActor { evidence_id } => format!("verified-actor\u{001f}{evidence_id}"),
            _ => self.kind().as_str().to_string(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CanonicalSource {
    pub number: u64,
    pub hash: String,
    pub generation: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RequestRequirements {
    pub transports: Vec<AdapterTransport>,
    pub caller: Option<CallerKind>,
    pub completions: Option<Vec<EthCallCompletion>>,
    pub effects: Option<Vec<EffectObservationKind>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SimulationExecutionMode {
    TopLevel,
    ImpersonatedCallFrame,
    ExecutorProgram,
}

impl SimulationExecutionMode {
    pub fn parse(s: &str, request_id: &str) -> Result<Self, String> {
        match s {
            "top-level" => Ok(Self::TopLevel),
            "impersonated-call-frame" => Ok(Self::ImpersonatedCallFrame),
            "executor-program" => Ok(Self::ExecutorProgram),
            _ => Err(format!("{request_id} unsupported simulation executionMode")),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::TopLevel => "top-level",
            Self::ImpersonatedCallFrame => "impersonated-call-frame",
            Self::ExecutorProgram => "executor-program",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExecutionAssetSide {
    Erc20,
    Native,
}

impl ExecutionAssetSide {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Erc20 => "erc20",
            Self::Native => "native",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StrictExecutionAssetBoundary {
    pub token_in: String,
    pub token_out: String,
    pub input_asset: ExecutionAssetSide,
    pub output_asset: ExecutionAssetSide,
    pub amount_in: BigInt,
    pub minimum: BigInt,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SimulationPreCall {
    pub caller: CallerRef,
    pub to: String,
    pub data: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SimulationCall {
    pub caller: CallerRef,
    pub execution_mode: Option<SimulationExecutionMode>,
    pub to: String,
    pub data: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ObservationAccount {
    Address(String),
    Caller(CallerRef),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenBalanceObservation {
    pub token: String,
    pub account: ObservationAccount,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenBalanceOverride {
    pub token: String,
    pub amount: BigInt,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FundedCallerOverrideIntent {
    pub caller: CallerRef,
    pub native_balance_wei: Option<BigInt>,
    pub token_balances: Option<Vec<TokenBalanceOverride>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SimulationRequest {
    pub is_effect_delta: bool,
    pub execution_asset_boundary: Option<StrictExecutionAssetBoundary>,
    pub pre_calls: Option<Vec<SimulationPreCall>>,
    pub call: SimulationCall,
    pub observe_token_balances: Option<Vec<TokenBalanceObservation>>,
    pub observe_total_supplies: Option<Vec<String>>,
    pub override_intent: FundedCallerOverrideIntent,
    pub observe: Vec<EffectObservationKind>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AdapterRequestBody {
    EthCall {
        to: String,
        data: String,
        caller: Option<CallerRef>,
        completion: EthCallCompletion,
    },
    GetCode {
        address: String,
    },
    GetStorage {
        address: String,
        slot: String,
    },
    Simulation(Box<SimulationRequest>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdapterRequest {
    pub id: String,
    pub required: Option<bool>,
    pub body: AdapterRequestBody,
}

impl AdapterRequest {
    pub fn transport(&self) -> AdapterTransport {
        match &self.body {
            AdapterRequestBody::EthCall { .. } => AdapterTransport::EthCall,
            AdapterRequestBody::GetCode { .. } => AdapterTransport::GetCode,
            AdapterRequestBody::GetStorage { .. } => AdapterTransport::GetStorage,
            AdapterRequestBody::Simulation(sim) => {
                if sim.is_effect_delta {
                    AdapterTransport::EffectDeltaSimulation
                } else {
                    AdapterTransport::StateOverrideSimulation
                }
            }
        }
    }

    fn caller_refs(&self) -> Vec<&CallerRef> {
        match &self.body {
            AdapterRequestBody::EthCall { caller, .. } => caller.iter().collect(),
            AdapterRequestBody::GetCode { .. } | AdapterRequestBody::GetStorage { .. } => {
                Vec::new()
            }
            AdapterRequestBody::Simulation(sim) => {
                let mut out = Vec::new();
                if let Some(pcs) = &sim.pre_calls {
                    for pc in pcs {
                        out.push(&pc.caller);
                    }
                }
                out.push(&sim.call.caller);
                out.push(&sim.override_intent.caller);
                if let Some(obs) = &sim.observe_token_balances {
                    for item in obs {
                        if let ObservationAccount::Caller(c) = &item.account {
                            out.push(c);
                        }
                    }
                }
                out
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StaticEvidenceReusePolicy {
    SourceLocal,
    ImmutableCode { code_subjects: Vec<String> },
    DependencyProof { dependency_keys: Vec<String> },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeclaredRequestProgram {
    pub requirements: RequestRequirements,
    pub requests: Vec<AdapterRequest>,
    pub reuse_policy: Option<StaticEvidenceReusePolicy>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeclaredStaticEvidenceProgram {
    pub requirements: RequestRequirements,
    pub requests: Vec<AdapterRequest>,
    pub reuse_policy: StaticEvidenceReusePolicy,
    pub request_fingerprint: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenDelta {
    pub token: String,
    pub account: String,
    pub delta: BigInt,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeDelta {
    pub account: String,
    pub delta: BigInt,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TotalSupplyDelta {
    pub token: String,
    pub delta: BigInt,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ObservedLog {
    pub address: String,
    pub topics: Vec<String>,
    pub data: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ObservedEffects {
    pub token_deltas: Option<Vec<TokenDelta>>,
    pub native_deltas: Option<Vec<NativeDelta>>,
    pub total_supply_deltas: Option<Vec<TotalSupplyDelta>>,
    pub logs: Option<Vec<ObservedLog>>,
    pub trace_ref: Option<String>,
}

impl ObservedEffects {
    /// Returns observed ERC-20 token deltas, failing closed when absent.
    pub fn require_token_deltas(&self) -> Result<&[TokenDelta], String> {
        self.token_deltas.as_deref().ok_or_else(|| {
            "claim proof gate: claim proof missing observed tokenDeltas".to_string()
        })
    }

    /// Returns observed native ETH deltas, failing closed when absent (`P0-19`).
    pub fn require_native_deltas(&self) -> Result<&[NativeDelta], String> {
        self.native_deltas.as_deref().ok_or_else(|| {
            "claim proof gate: native ETH claim proof missing observed nativeDeltas".to_string()
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustedTransportProvenance {
    pub kind: String,
    pub fingerprint: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestResultCompletion {
    Returned,
    RevertedAsDeclared,
}

impl RequestResultCompletion {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Returned => "returned",
            Self::RevertedAsDeclared => "reverted-as-declared",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AdapterRequestResult {
    Ok {
        id: String,
        source: CanonicalSource,
        provenance: TrustedTransportProvenance,
        completion: RequestResultCompletion,
        data: String,
        effects: Option<ObservedEffects>,
    },
    Failed {
        id: String,
        source: CanonicalSource,
        failure: String,
    },
}

// --- Self-contained tagged canonical SHA-256 matching canonical-value.ts ---

#[derive(Debug, Clone)]
enum Canon {
    Null,
    Bool(bool),
    Str(String),
    Num(i64),
    BigInt(BigInt),
    Arr(Vec<Canon>),
    Obj(IndexMap<String, Canon>),
}

fn push_json_str(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write as _;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn write_canon(v: &Canon, out: &mut String) {
    match v {
        Canon::Null => out.push_str("[\"null\"]"),
        Canon::Bool(true) => out.push_str("[\"boolean\",true]"),
        Canon::Bool(false) => out.push_str("[\"boolean\",false]"),
        Canon::Str(s) => {
            out.push_str("[\"string\",");
            push_json_str(out, s);
            out.push(']');
        }
        Canon::Num(n) => {
            out.push_str("[\"number\",");
            push_json_str(out, &n.to_string());
            out.push(']');
        }
        Canon::BigInt(bi) => {
            out.push_str("[\"bigint\",");
            push_json_str(out, &bi.to_string());
            out.push(']');
        }
        Canon::Arr(items) => {
            out.push_str("[\"array\",[");
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_canon(item, out);
            }
            out.push_str("]]");
        }
        Canon::Obj(map) => {
            let mut keys: Vec<&str> = map.keys().map(String::as_str).collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            out.push_str("[\"object\",[");
            for (i, k) in keys.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push('[');
                push_json_str(out, k);
                out.push(',');
                if let Some(val) = map.get(*k) {
                    write_canon(val, out);
                }
                out.push(']');
            }
            out.push_str("]]");
        }
    }
}

fn hash_canon(v: &Canon) -> String {
    let mut s = String::new();
    write_canon(v, &mut s);
    hex::encode(Sha256::digest(s.as_bytes()))
}

fn max_uint256() -> BigInt {
    (BigInt::from(1u8) << 256usize) - BigInt::from(1u8)
}

fn assert_hex_address(value: &str, label: &str) -> Result<(), String> {
    if value.len() == 42
        && value.starts_with("0x")
        && value.as_bytes()[2..].iter().all(|b| b.is_ascii_hexdigit())
    {
        Ok(())
    } else {
        Err(format!("{label} must be a 20-byte hex address"))
    }
}

fn assert_hex_bytes(value: &str, label: &str) -> Result<(), String> {
    if let Some(rest) = value.strip_prefix("0x")
        && rest.len().is_multiple_of(2)
        && rest.bytes().all(|b| b.is_ascii_hexdigit())
    {
        Ok(())
    } else {
        Err(format!("{label} must be even-length hex bytes"))
    }
}

fn assert_hex_32(value: &str, msg: &str) -> Result<(), String> {
    if value.len() == 66
        && value.starts_with("0x")
        && value.as_bytes()[2..].iter().all(|b| b.is_ascii_hexdigit())
    {
        Ok(())
    } else {
        Err(msg.to_string())
    }
}

fn parse_checksum_or_lower_addr(value: &str) -> Result<String, String> {
    if value.len() != 42
        || !value.starts_with("0x")
        || !value.as_bytes()[2..].iter().all(|b| b.is_ascii_hexdigit())
    {
        return Err("strict execution asset address".to_string());
    }
    let hex_part = &value[2..];
    let has_lower = hex_part.bytes().any(|b| b.is_ascii_lowercase());
    let has_upper = hex_part.bytes().any(|b| b.is_ascii_uppercase());
    if has_lower && has_upper {
        let parsed: Address = value
            .parse()
            .map_err(|_| "strict execution asset address".to_string())?;
        if parsed.to_checksum(None) != value {
            return Err("strict execution asset address".to_string());
        }
    }
    Ok(value.to_ascii_lowercase())
}

pub fn assert_strict_execution_asset_boundary(
    b: &StrictExecutionAssetBoundary,
) -> Result<(), String> {
    let max_u = max_uint256();
    if b.amount_in <= BigInt::from(0u8)
        || b.amount_in > max_u
        || b.minimum < BigInt::from(0u8)
        || b.minimum > max_u
    {
        return Err("strict execution asset boundary declaration".to_string());
    }
    let in_native = b.input_asset == ExecutionAssetSide::Native;
    let out_native = b.output_asset == ExecutionAssetSide::Native;
    if !in_native && !out_native {
        return Err("strict execution asset boundary declaration".to_string());
    }
    let tok_in = parse_checksum_or_lower_addr(&b.token_in)?;
    let tok_out = parse_checksum_or_lower_addr(&b.token_out)?;
    if (in_native && out_native)
        || tok_in == tok_out
        || (if in_native { &tok_in } else { &tok_out }) != WETH_LOWER
    {
        return Err("execution native graph binding".to_string());
    }
    if tok_in == ZERO_ADDR_LOWER || tok_out == ZERO_ADDR_LOWER {
        return Err("strict execution asset address".to_string());
    }
    Ok(())
}

fn caller_ref_canon(caller: Option<&CallerRef>) -> Canon {
    match caller {
        None | Some(CallerRef::None) => Canon::Null,
        Some(CallerRef::VerifiedActor { evidence_id }) => {
            let mut m = IndexMap::new();
            m.insert("kind".to_string(), Canon::Str("verified-actor".to_string()));
            m.insert("evidenceId".to_string(), Canon::Str(evidence_id.clone()));
            Canon::Obj(m)
        }
        Some(other) => {
            let mut m = IndexMap::new();
            m.insert(
                "kind".to_string(),
                Canon::Str(other.kind().as_str().to_string()),
            );
            Canon::Obj(m)
        }
    }
}

fn physical_request_canon(req: &AdapterRequest) -> Canon {
    let mut m = IndexMap::new();
    match &req.body {
        AdapterRequestBody::EthCall {
            to,
            data,
            caller,
            completion,
        } => {
            m.insert("kind".to_string(), Canon::Str("eth-call".to_string()));
            m.insert("to".to_string(), Canon::Str(to.to_ascii_lowercase()));
            m.insert("data".to_string(), Canon::Str(data.to_ascii_lowercase()));
            m.insert("caller".to_string(), caller_ref_canon(caller.as_ref()));
            m.insert(
                "completion".to_string(),
                Canon::Str(completion.as_str().to_string()),
            );
        }
        AdapterRequestBody::GetCode { address } => {
            m.insert("kind".to_string(), Canon::Str("get-code".to_string()));
            m.insert(
                "address".to_string(),
                Canon::Str(address.to_ascii_lowercase()),
            );
        }
        AdapterRequestBody::GetStorage { address, slot } => {
            m.insert("kind".to_string(), Canon::Str("get-storage".to_string()));
            m.insert(
                "address".to_string(),
                Canon::Str(address.to_ascii_lowercase()),
            );
            m.insert("slot".to_string(), Canon::Str(slot.to_ascii_lowercase()));
        }
        AdapterRequestBody::Simulation(sim) => {
            let SimulationRequest {
                is_effect_delta,
                execution_asset_boundary,
                pre_calls,
                call,
                observe_token_balances,
                observe_total_supplies,
                override_intent,
                observe,
            } = sim.as_ref();
            m.insert(
                "kind".to_string(),
                Canon::Str(if *is_effect_delta {
                    "effect-delta-simulation".to_string()
                } else {
                    "state-override-simulation".to_string()
                }),
            );
            if let Some(b) = execution_asset_boundary {
                let mut ea = IndexMap::new();
                ea.insert(
                    "input".to_string(),
                    Canon::Str(b.input_asset.as_str().to_string()),
                );
                ea.insert(
                    "output".to_string(),
                    Canon::Str(b.output_asset.as_str().to_string()),
                );
                let mut bm = IndexMap::new();
                bm.insert(
                    "tokenIn".to_string(),
                    Canon::Str(b.token_in.to_ascii_lowercase()),
                );
                bm.insert(
                    "tokenOut".to_string(),
                    Canon::Str(b.token_out.to_ascii_lowercase()),
                );
                bm.insert("executionAssets".to_string(), Canon::Obj(ea));
                bm.insert("amountIn".to_string(), Canon::BigInt(b.amount_in.clone()));
                bm.insert("minimum".to_string(), Canon::BigInt(b.minimum.clone()));
                m.insert("executionAssetBoundary".to_string(), Canon::Obj(bm));
            }
            let pcs = pre_calls
                .as_deref()
                .unwrap_or(&[])
                .iter()
                .map(|c| {
                    let mut cm = IndexMap::new();
                    cm.insert("caller".to_string(), caller_ref_canon(Some(&c.caller)));
                    cm.insert("to".to_string(), Canon::Str(c.to.to_ascii_lowercase()));
                    cm.insert("data".to_string(), Canon::Str(c.data.to_ascii_lowercase()));
                    Canon::Obj(cm)
                })
                .collect();
            m.insert("preCalls".to_string(), Canon::Arr(pcs));

            let mut call_m = IndexMap::new();
            call_m.insert("caller".to_string(), caller_ref_canon(Some(&call.caller)));
            if let Some(mode) = call.execution_mode {
                call_m.insert(
                    "executionMode".to_string(),
                    Canon::Str(mode.as_str().to_string()),
                );
            }
            call_m.insert("to".to_string(), Canon::Str(call.to.to_ascii_lowercase()));
            call_m.insert(
                "data".to_string(),
                Canon::Str(call.data.to_ascii_lowercase()),
            );
            m.insert("call".to_string(), Canon::Obj(call_m));

            if let Some(obs_tb) = observe_token_balances {
                let items = obs_tb
                    .iter()
                    .map(|item| {
                        let mut im = IndexMap::new();
                        im.insert(
                            "token".to_string(),
                            Canon::Str(item.token.to_ascii_lowercase()),
                        );
                        let acc = match &item.account {
                            ObservationAccount::Address(a) => Canon::Str(a.to_ascii_lowercase()),
                            ObservationAccount::Caller(c) => caller_ref_canon(Some(c)),
                        };
                        im.insert("account".to_string(), acc);
                        Canon::Obj(im)
                    })
                    .collect();
                m.insert("observeTokenBalances".to_string(), Canon::Arr(items));
            }
            if let Some(obs_ts) = observe_total_supplies {
                let items = obs_ts
                    .iter()
                    .map(|t| Canon::Str(t.to_ascii_lowercase()))
                    .collect();
                m.insert("observeTotalSupplies".to_string(), Canon::Arr(items));
            }

            let mut oi = IndexMap::new();
            oi.insert(
                "caller".to_string(),
                caller_ref_canon(Some(&override_intent.caller)),
            );
            oi.insert(
                "nativeBalanceWei".to_string(),
                match &override_intent.native_balance_wei {
                    Some(v) => Canon::BigInt(v.clone()),
                    None => Canon::Null,
                },
            );
            let tbs = override_intent
                .token_balances
                .as_deref()
                .unwrap_or(&[])
                .iter()
                .map(|tb| {
                    let mut tm = IndexMap::new();
                    tm.insert(
                        "token".to_string(),
                        Canon::Str(tb.token.to_ascii_lowercase()),
                    );
                    tm.insert("amount".to_string(), Canon::BigInt(tb.amount.clone()));
                    Canon::Obj(tm)
                })
                .collect();
            oi.insert("tokenBalances".to_string(), Canon::Arr(tbs));
            m.insert("overrideIntent".to_string(), Canon::Obj(oi));

            m.insert(
                "observe".to_string(),
                Canon::Arr(
                    observe
                        .iter()
                        .map(|o| Canon::Str(o.as_str().to_string()))
                        .collect(),
                ),
            );
        }
    }
    Canon::Obj(m)
}

pub fn physical_adapter_request_fingerprint(request: &AdapterRequest) -> String {
    hash_canon(&physical_request_canon(request))
}

pub fn physical_request_set_fingerprint(requests: &[AdapterRequest]) -> String {
    let mut fps: Vec<String> = requests
        .iter()
        .map(physical_adapter_request_fingerprint)
        .collect();
    fps.sort();
    hash_canon(&Canon::Arr(fps.into_iter().map(Canon::Str).collect()))
}

pub fn request_set_fingerprint(requests: &[AdapterRequest]) -> String {
    let mut rows: Vec<(&str, Canon)> = requests
        .iter()
        .map(|req| {
            let mut m = IndexMap::new();
            m.insert("id".to_string(), Canon::Str(req.id.clone()));
            m.insert(
                "required".to_string(),
                Canon::Bool(req.required != Some(false)),
            );
            m.insert("physical".to_string(), physical_request_canon(req));
            (req.id.as_str(), Canon::Obj(m))
        })
        .collect();
    rows.sort_by_key(|(a, _)| *a);
    hash_canon(&Canon::Arr(rows.into_iter().map(|(_, c)| c).collect()))
}

fn observed_effects_canon(effects: Option<&ObservedEffects>) -> Canon {
    let Some(e) = effects else {
        return Canon::Null;
    };
    let mut m = IndexMap::new();
    let tds = e
        .token_deltas
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|item| {
            let mut im = IndexMap::new();
            im.insert(
                "token".to_string(),
                Canon::Str(item.token.to_ascii_lowercase()),
            );
            im.insert(
                "account".to_string(),
                Canon::Str(item.account.to_ascii_lowercase()),
            );
            im.insert("delta".to_string(), Canon::BigInt(item.delta.clone()));
            Canon::Obj(im)
        })
        .collect();
    m.insert("tokenDeltas".to_string(), Canon::Arr(tds));
    let nds = e
        .native_deltas
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|item| {
            let mut im = IndexMap::new();
            im.insert(
                "account".to_string(),
                Canon::Str(item.account.to_ascii_lowercase()),
            );
            im.insert("delta".to_string(), Canon::BigInt(item.delta.clone()));
            Canon::Obj(im)
        })
        .collect();
    m.insert("nativeDeltas".to_string(), Canon::Arr(nds));
    let tsds = e
        .total_supply_deltas
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|item| {
            let mut im = IndexMap::new();
            im.insert(
                "token".to_string(),
                Canon::Str(item.token.to_ascii_lowercase()),
            );
            im.insert("delta".to_string(), Canon::BigInt(item.delta.clone()));
            Canon::Obj(im)
        })
        .collect();
    m.insert("totalSupplyDeltas".to_string(), Canon::Arr(tsds));
    let logs = e
        .logs
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|log| {
            let mut lm = IndexMap::new();
            lm.insert(
                "address".to_string(),
                Canon::Str(log.address.to_ascii_lowercase()),
            );
            lm.insert(
                "topics".to_string(),
                Canon::Arr(
                    log.topics
                        .iter()
                        .map(|t| Canon::Str(t.to_ascii_lowercase()))
                        .collect(),
                ),
            );
            lm.insert(
                "data".to_string(),
                Canon::Str(log.data.to_ascii_lowercase()),
            );
            Canon::Obj(lm)
        })
        .collect();
    m.insert("logs".to_string(), Canon::Arr(logs));
    m.insert(
        "traceRef".to_string(),
        Canon::Str(e.trace_ref.clone().unwrap_or_default()),
    );
    Canon::Obj(m)
}

pub fn fingerprint_trusted_results(results: &[AdapterRequestResult]) -> String {
    let mut rows: Vec<(&str, Canon)> = Vec::new();
    for res in results {
        if let AdapterRequestResult::Ok {
            id,
            source,
            provenance,
            completion,
            data,
            effects,
        } = res
        {
            let mut src_m = IndexMap::new();
            src_m.insert("number".to_string(), Canon::Num(source.number as i64));
            src_m.insert(
                "hash".to_string(),
                Canon::Str(source.hash.to_ascii_lowercase()),
            );
            src_m.insert(
                "generation".to_string(),
                Canon::Num(source.generation as i64),
            );

            let mut prov_m = IndexMap::new();
            prov_m.insert("kind".to_string(), Canon::Str(provenance.kind.clone()));
            prov_m.insert(
                "fingerprint".to_string(),
                Canon::Str(provenance.fingerprint.clone()),
            );

            let mut m = IndexMap::new();
            m.insert("id".to_string(), Canon::Str(id.clone()));
            m.insert("source".to_string(), Canon::Obj(src_m));
            m.insert("provenance".to_string(), Canon::Obj(prov_m));
            m.insert(
                "completion".to_string(),
                Canon::Str(completion.as_str().to_string()),
            );
            m.insert("data".to_string(), Canon::Str(data.to_ascii_lowercase()));
            m.insert(
                "effects".to_string(),
                observed_effects_canon(effects.as_ref()),
            );
            rows.push((id.as_str(), Canon::Obj(m)));
        }
    }
    rows.sort_by_key(|(a, _)| *a);
    hash_canon(&Canon::Arr(rows.into_iter().map(|(_, c)| c).collect()))
}

pub fn validate_requirements(req: &RequestRequirements) -> Result<(), String> {
    let mut seen_t = IndexSet::new();
    for &t in &req.transports {
        if !seen_t.insert(t) {
            return Err("request requirements transports must be unique".to_string());
        }
    }
    if let Some(ref comps) = req.completions {
        let mut seen_c = IndexSet::new();
        for &c in comps {
            if !seen_c.insert(c) {
                return Err("request requirements completions must be unique".to_string());
            }
        }
    }
    if let Some(ref effs) = req.effects {
        let mut seen_e = IndexSet::new();
        for &e in effs {
            if !seen_e.insert(e) {
                return Err("request requirements effects must be unique".to_string());
            }
        }
    }
    Ok(())
}

pub fn validate_reuse_policy(
    policy: &StaticEvidenceReusePolicy,
) -> Result<StaticEvidenceReusePolicy, String> {
    match policy {
        StaticEvidenceReusePolicy::SourceLocal => Ok(StaticEvidenceReusePolicy::SourceLocal),
        StaticEvidenceReusePolicy::ImmutableCode { code_subjects } => {
            if code_subjects.is_empty() {
                return Err("immutable-code reuse requires at least one code subject".to_string());
            }
            let mut subjects = IndexSet::new();
            for s in code_subjects {
                assert_hex_address(s, "immutable-code subject")?;
                let low = s.to_ascii_lowercase();
                if !subjects.insert(low.clone()) {
                    return Err(format!("duplicate immutable-code subject: {low}"));
                }
            }
            Ok(StaticEvidenceReusePolicy::ImmutableCode {
                code_subjects: subjects.into_iter().collect(),
            })
        }
        StaticEvidenceReusePolicy::DependencyProof { dependency_keys } => {
            if dependency_keys.is_empty() {
                return Err(
                    "dependency-proof reuse requires at least one dependency key".to_string(),
                );
            }
            let mut unique = IndexSet::new();
            for k in dependency_keys {
                if k.is_empty() || k.trim() != k {
                    return Err(
                        "static dependency keys must be non-empty and canonical".to_string()
                    );
                }
                if !unique.insert(k.clone()) {
                    return Err(format!("duplicate static dependency key: {k}"));
                }
            }
            Ok(StaticEvidenceReusePolicy::DependencyProof {
                dependency_keys: unique.into_iter().collect(),
            })
        }
    }
}

fn validate_request_shape(req: &AdapterRequest) -> Result<(), String> {
    if req.id.is_empty() || req.id.trim() != req.id {
        return Err(
            "adapter request id must be non-empty without surrounding whitespace".to_string(),
        );
    }
    match &req.body {
        AdapterRequestBody::EthCall {
            to, data, caller, ..
        } => {
            assert_hex_address(to, &format!("{} eth-call target", req.id))?;
            assert_hex_bytes(data, &format!("{} eth-call data", req.id))?;
            if let Some(c) = caller {
                c.validate()?;
            }
        }
        AdapterRequestBody::GetCode { address } => {
            assert_hex_address(address, &format!("{} code address", req.id))?;
        }
        AdapterRequestBody::GetStorage { address, slot } => {
            assert_hex_address(address, &format!("{} storage address", req.id))?;
            assert_hex_32(
                slot,
                &format!("{} storage slot must be 32-byte hex", req.id),
            )?;
        }
        AdapterRequestBody::Simulation(sim) => {
            let SimulationRequest {
                execution_asset_boundary,
                pre_calls,
                call,
                observe_token_balances,
                observe_total_supplies,
                override_intent,
                observe,
                ..
            } = sim.as_ref();
            if let Some(obs_tb) = observe_token_balances {
                for item in obs_tb {
                    assert_hex_address(&item.token, &format!("{} observation token", req.id))?;
                    match &item.account {
                        ObservationAccount::Address(a) => {
                            assert_hex_address(a, &format!("{} observation account", req.id))?;
                        }
                        ObservationAccount::Caller(c) => {
                            c.validate()?;
                            if c.kind() == CallerKind::None {
                                return Err(format!(
                                    "{} token-balance observation requires an account",
                                    req.id
                                ));
                            }
                            if c.kind() == CallerKind::TransactionOrigin {
                                return Err(format!(
                                    "{} unsupported transaction-origin token-balance observation",
                                    req.id
                                ));
                            }
                        }
                    }
                }
            }
            if let Some(obs_ts) = observe_total_supplies {
                if !observe.contains(&EffectObservationKind::TotalSupplyDelta) {
                    return Err(format!(
                        "{} supply observations require an array and declared total-supply-delta",
                        req.id
                    ));
                }
                let mut seen = IndexSet::new();
                for token in obs_ts {
                    assert_hex_address(token, &format!("{} supply observation token", req.id))?;
                    let low = token.to_ascii_lowercase();
                    if low == ZERO_ADDR_LOWER || !seen.insert(low) {
                        return Err(format!(
                            "{} supply observations contain zero or duplicate token",
                            req.id
                        ));
                    }
                }
            }
            if let Some(pcs) = pre_calls {
                for pc in pcs {
                    pc.caller.validate()?;
                    assert_hex_address(&pc.to, &format!("{} simulation preCall target", req.id))?;
                    assert_hex_bytes(&pc.data, &format!("{} simulation preCall data", req.id))?;
                }
            }
            call.caller.validate()?;
            if let Some(b) = execution_asset_boundary {
                assert_strict_execution_asset_boundary(b)?;
                if call.execution_mode != Some(SimulationExecutionMode::ExecutorProgram)
                    || call.caller.kind() != CallerKind::Executor
                    || !observe.contains(&EffectObservationKind::NativeDelta)
                    || !observe.contains(&EffectObservationKind::TokenDelta)
                {
                    return Err(format!(
                        "{} native boundary requires an observed executor program",
                        req.id
                    ));
                }
                for tok in [&b.token_in, &b.token_out] {
                    let has_obs =
                        observe_token_balances
                            .as_deref()
                            .unwrap_or(&[])
                            .iter()
                            .any(|item| {
                                item.token.eq_ignore_ascii_case(tok)
                                    && matches!(
                                        item.account,
                                        ObservationAccount::Caller(CallerRef::Executor)
                                    )
                            });
                    if !has_obs {
                        return Err(format!(
                            "{} native boundary requires input and output observations",
                            req.id
                        ));
                    }
                }
            }
            if call.execution_mode == Some(SimulationExecutionMode::ExecutorProgram)
                && (call.caller.kind() != CallerKind::Executor
                    || override_intent.caller.kind() != CallerKind::Executor
                    || !pre_calls.as_deref().unwrap_or(&[]).is_empty())
            {
                return Err(format!(
                    "{} executor program requires executor authority and owns its setup",
                    req.id
                ));
            }
            assert_hex_address(&call.to, &format!("{} simulation target", req.id))?;
            assert_hex_bytes(&call.data, &format!("{} simulation data", req.id))?;
            override_intent.caller.validate()?;
            if let Some(tbs) = &override_intent.token_balances {
                for tb in tbs {
                    assert_hex_address(&tb.token, &format!("{} override token", req.id))?;
                }
            }
        }
    }
    Ok(())
}

pub fn declare_request_program(
    requirements: &RequestRequirements,
    requests: &[AdapterRequest],
    reuse_policy: Option<&StaticEvidenceReusePolicy>,
) -> Result<DeclaredRequestProgram, String> {
    validate_requirements(requirements)?;
    let resolved_policy = reuse_policy.map(validate_reuse_policy).transpose()?;

    let mut seen_ids = IndexSet::new();
    for req in requests {
        if !seen_ids.insert(req.id.clone()) {
            return Err(format!("adapter request id must be unique: {}", req.id));
        }
        validate_request_shape(req)?;
    }

    let completed_completions = match &requirements.completions {
        Some(c) => c.clone(),
        None => {
            let mut set = IndexSet::new();
            for req in requests {
                if let AdapterRequestBody::EthCall { completion, .. } = &req.body {
                    set.insert(*completion);
                }
            }
            let mut v: Vec<EthCallCompletion> = set.into_iter().collect();
            v.sort_by_key(|c| c.as_str());
            v
        }
    };

    let completed = RequestRequirements {
        transports: requirements.transports.clone(),
        caller: requirements.caller,
        completions: Some(completed_completions.clone()),
        effects: requirements.effects.clone(),
    };

    let transports: IndexSet<AdapterTransport> = completed.transports.iter().copied().collect();
    let mut used_transports = IndexSet::new();
    let completions: IndexSet<EthCallCompletion> = completed_completions.iter().copied().collect();
    let mut used_completions = IndexSet::new();
    let effects: IndexSet<EffectObservationKind> = completed
        .effects
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .copied()
        .collect();
    let mut used_effects = IndexSet::new();
    let mut caller_uses = 0usize;
    let max_u = max_uint256();
    let zero = BigInt::from(0u8);

    for req in requests {
        let tr = req.transport();
        used_transports.insert(tr);
        if !transports.contains(&tr) {
            return Err(format!(
                "adapter request {} uses undeclared transport {}",
                req.id,
                tr.as_str()
            ));
        }
        if let AdapterRequestBody::EthCall { completion, .. } = &req.body {
            used_completions.insert(*completion);
            if !completions.contains(completion) {
                return Err(format!(
                    "adapter request {} uses undeclared completion {}",
                    req.id,
                    completion.as_str()
                ));
            }
            if *completion == EthCallCompletion::ReturnOrRevertData
                && effects.contains(&EffectObservationKind::RevertData)
            {
                used_effects.insert(EffectObservationKind::RevertData);
            } else if effects.contains(&EffectObservationKind::ReturnData) {
                used_effects.insert(EffectObservationKind::ReturnData);
            }
        }
        for caller in req.caller_refs() {
            if caller.kind() != CallerKind::None
                && matches!(completed.caller, None | Some(CallerKind::None))
            {
                return Err(format!(
                    "adapter request {} uses caller without a caller requirement",
                    req.id
                ));
            }
            if caller.kind() == CallerKind::None {
                continue;
            }
            caller_uses += 1;
            if Some(caller.kind()) != completed.caller {
                return Err(format!(
                    "adapter request {} caller {} does not match requirement {:?}",
                    req.id,
                    caller.kind().as_str(),
                    completed.caller
                ));
            }
        }
        if let AdapterRequestBody::Simulation(sim) = &req.body {
            let SimulationRequest {
                pre_calls,
                call,
                override_intent,
                observe,
                ..
            } = sim.as_ref();
            if call.caller.key() != override_intent.caller.key() {
                return Err(format!(
                    "adapter request {} override caller must match call caller",
                    req.id
                ));
            }
            for pc in pre_calls.as_deref().unwrap_or(&[]) {
                if pc.caller.key() != call.caller.key() {
                    return Err(format!(
                        "adapter request {} preCall caller must match call caller",
                        req.id
                    ));
                }
            }
            if let Some(ref wei) = override_intent.native_balance_wei
                && (wei < &zero || wei > &max_u)
            {
                return Err(format!(
                    "adapter request {} native override must fit uint256",
                    req.id
                ));
            }
            let mut seen_tokens = IndexSet::new();
            for tb in override_intent.token_balances.as_deref().unwrap_or(&[]) {
                if tb.amount < zero || tb.amount > max_u {
                    return Err(format!(
                        "adapter request {} token override must fit uint256",
                        req.id
                    ));
                }
                let low = tb.token.to_ascii_lowercase();
                if !seen_tokens.insert(low.clone()) {
                    return Err(format!(
                        "adapter request {} has duplicate token override {low}",
                        req.id
                    ));
                }
            }
            let mut observed = IndexSet::new();
            for &eff in observe {
                if !observed.insert(eff) {
                    return Err(format!(
                        "adapter request {} has duplicate effect {}",
                        req.id,
                        eff.as_str()
                    ));
                }
                used_effects.insert(eff);
                if !effects.contains(&eff) {
                    return Err(format!(
                        "adapter request {} observes undeclared effect {}",
                        req.id,
                        eff.as_str()
                    ));
                }
            }
        }
    }

    for t in &transports {
        if !used_transports.contains(t) {
            return Err(format!(
                "declared request transport {} is not used by any request",
                t.as_str()
            ));
        }
    }
    for c in &completions {
        if !used_completions.contains(c) {
            return Err(format!(
                "declared request completion {} is not used by any request",
                c.as_str()
            ));
        }
    }
    if let Some(caller_req) = completed.caller
        && caller_req != CallerKind::None
        && caller_uses == 0
    {
        return Err(format!(
            "request caller requirement {} is not used by any request",
            caller_req.as_str()
        ));
    }
    for e in &used_effects {
        if !effects.contains(e) {
            return Err(format!("request uses undeclared effect {}", e.as_str()));
        }
    }
    for e in &effects {
        if !used_effects.contains(e) {
            return Err(format!(
                "declared request effect {} is not observed by any request",
                e.as_str()
            ));
        }
    }

    Ok(DeclaredRequestProgram {
        requirements: completed,
        requests: requests.to_vec(),
        reuse_policy: resolved_policy,
    })
}

pub fn declare_static_evidence_program(
    requirements: &RequestRequirements,
    requests: &[AdapterRequest],
    reuse_policy: &StaticEvidenceReusePolicy,
) -> Result<DeclaredStaticEvidenceProgram, String> {
    let declared = declare_request_program(requirements, requests, Some(reuse_policy))?;
    let policy = declared
        .reuse_policy
        .ok_or_else(|| "static evidence program must declare a reuse policy".to_string())?;
    let request_fingerprint = request_set_fingerprint(&declared.requests);
    Ok(DeclaredStaticEvidenceProgram {
        requirements: declared.requirements,
        requests: declared.requests,
        reuse_policy: policy,
        request_fingerprint,
    })
}
