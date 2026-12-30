//! Fail-closed `SEARCHER_*` environment variable & CLI configuration resolver aligned with
//! `rust/obligations-source.toml` and `listener/src/searcher/runtime/runtime-environment.ts`.
//!
//! Hard invariants (`E-02`, ADR-002, ADR-008):
//! - ZERO silent defaults on critical safety/economic/mode switches.
//! - Mandatory injected `RuntimeClock` per entrypoint (`SystemClock` for `live`,
//!   `VirtualClock` / `RebasedWall1xClock` for `replay`, `VirtualClock` for `accept`).
//! - Fail-closed validation of `--replay-mode=production` overrides, blind-audit gates,
//!   contradictory dry-run/broadcast switches, address formats, and numeric bounds.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use alloy_primitives::{Address, U256};
use mev_contracts::{
    EntryMode, InputJournalMetadataPeek, InputJournalReader, LiveSafetyConfig, OpportunitySource,
    OrderflowStreamKind, RebasedWall1xClock, ReplayTimingMode, RuntimeClock,
    SourceExecutionProfileTable, SystemClock, VirtualClock, WaveChannelKind, INPUT_JOURNAL_FILENAME,
};
use mev_core::evaluator::ReplayDiscipline;
use mev_submitter::safety::{assert_pending_bounded_live_session, BoundedLiveSessionMarker};
use mev_submitter::{clamp_ofa_target_block_span, DEFAULT_OFA_TARGET_BLOCK_SPAN};
use serde::Deserialize;

use crate::cli::{AcceptArgs, CliReplayMode, CommonBootstrapArgs, LiveArgs, ReplayArgs};

/// Default mainnet BotVM executor address (`profile.json` / `PRODUCTION_BOTVM_ADDRESS`).
pub const CANONICAL_DRY_RUN_EXECUTOR: &str = "0xC02FC3e648d963F146f60bcEb3C5A5488EB333e9";
/// Default mainnet BotVM owner address (`profile.json` / `PRODUCTION_BOTVM_OWNER`).
pub const CANONICAL_DRY_RUN_OWNER: &str = "0xb8578B6de173C8554FF0390dB5a7effA567DDA3c";
/// Default non-zero placeholder tipper address for offline dry-run verification.
pub const CANONICAL_DRY_RUN_TIPPER: &str = "0x7777777777777777777777777777777777777777";

/// Abstract environment lookup enabling 100% deterministic unit tests without mutating global env.
pub trait EnvSource {
    fn get(&self, key: &str) -> Option<String>;
    fn keys_with_prefix(&self, prefix: &str) -> Vec<(String, String)>;
}

/// Real OS process environment.
pub struct ProcessEnv;

impl EnvSource for ProcessEnv {
    fn get(&self, key: &str) -> Option<String> {
        std::env::var(key).ok()
    }

    fn keys_with_prefix(&self, prefix: &str) -> Vec<(String, String)> {
        std::env::vars()
            .filter(|(k, _)| k.starts_with(prefix))
            .collect()
    }
}

/// In-memory map environment for deterministic testing.
#[cfg(test)]
#[derive(Debug, Default, Clone)]
pub struct MapEnv(pub BTreeMap<String, String>);

#[cfg(test)]
impl MapEnv {
    pub fn with(mut self, k: impl Into<String>, v: impl Into<String>) -> Self {
        self.0.insert(k.into(), v.into());
        self
    }
}

#[cfg(test)]
impl EnvSource for MapEnv {
    fn get(&self, key: &str) -> Option<String> {
        self.0.get(key).cloned()
    }

    fn keys_with_prefix(&self, prefix: &str) -> Vec<(String, String)> {
        self.0
            .iter()
            .filter(|(k, _)| k.starts_with(prefix))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplayExecutionMode {
    Production,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuntimeCodeSourceMode {
    Workspace,
    Release,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BribeGasBasis {
    Measured,
    Effective,
    Fallback,
}

impl BribeGasBasis {
    pub fn parse_strict(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "measured-gas" => Ok(Self::Measured),
            "effective-gas" => Ok(Self::Effective),
            "fallback-gas" => Ok(Self::Fallback),
            other => Err(format!(
                "Invalid SEARCHER_BRIBE_GAS_BASIS '{other}' (expected measured-gas | effective-gas | fallback-gas)"
            )),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProfitModeKind {
    PositiveEv,
    MaxProfit,
}

impl ProfitModeKind {
    pub fn parse_strict(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "positive-ev" => Ok(Self::PositiveEv),
            "max-profit" => Ok(Self::MaxProfit),
            other => Err(format!(
                "Invalid profit mode '{other}' (expected positive-ev | max-profit)"
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::PositiveEv => "positive-ev",
            Self::MaxProfit => "max-profit",
        }
    }
}

/// Complete resolved, validated configuration shared identically across `live | replay | accept`.
#[derive(Clone)]
pub struct ResolvedRuntimeConfig {
    pub entry_mode: EntryMode,
    pub run_dir: PathBuf,
    pub run_id: String,
    pub chain_id: u64,
    pub dry_run: bool,
    pub broadcast_enabled: bool,
    pub safety_config: LiveSafetyConfig,
    pub clock: Arc<dyn RuntimeClock>,
    /// Typed `VirtualClock` handle for deterministic replay so `ReplayBlockFeed` /
    /// `ReplayOrderflowFeed` advance the exact same clock instance seen by `SearcherCore` / telemetry.
    pub replay_virtual_clock: Option<Arc<VirtualClock>>,
    /// Typed `RebasedWall1xClock` handle for Wall1x replay so `ReplayOrderflowFeed` paces against
    /// the exact same rebased clock instance seen by `SearcherCore` / telemetry.
    pub replay_rebased_clock: Option<Arc<RebasedWall1xClock>>,
    /// Peeked metadata from `--input-journal` (header, first record `wall_ms`, first block).
    pub input_journal_meta: Option<InputJournalMetadataPeek>,
    pub replay_timing: ReplayTimingMode,
    pub replay_execution_mode: ReplayExecutionMode,
    pub runtime_source: RuntimeCodeSourceMode,
    pub diagnostic_overrides: Vec<String>,
    pub ready_dir: Option<PathBuf>,
    pub release_dir: Option<PathBuf>,
    /// External fail-closed SHA-256 identity lock for `release.json` (`--expected-release-sha256` /
    /// `MEV_EXPECTED_RELEASE_SHA256`, P0-15).
    pub expected_release_sha256: Option<String>,
    /// Explicit local/dev diagnostic opt-in allowing unpinned sealed package loading (default:
    /// `false`; forbidden in `live`, `accept --enforce-active`, and `replay --replay-mode=production`).
    pub allow_unpinned_release: bool,
    pub acceptance_root: Option<PathBuf>,
    pub venues_root: Option<PathBuf>,
    /// Recorded `input-journal.zst` file path for `replay` mode (Cut 1 single-pipeline input).
    pub input_journal_path: Option<PathBuf>,
    /// Optional pure first-block L0 cold-start cache directory (deletable anytime).
    pub l0_cache_dir: Option<PathBuf>,
    /// Replay execution discipline (`DeterministicParity` vs `LiveEquivalent`).
    pub replay_discipline: ReplayDiscipline,
    /// Optional deterministic committed-block stop cap (`--max-blocks <N>`).
    pub max_blocks: Option<u64>,
    /// Accept-only continuation directory (used strictly by `accept` mode, never by `live`/`replay`).
    pub seed_continuation_dir: Option<PathBuf>,
    pub mdbx_path: Option<PathBuf>,
    pub enabled_streams: Vec<OrderflowStreamKind>,
    pub enabled_channels: Vec<WaveChannelKind>,
    pub bounded_live_session_path: Option<PathBuf>,
    pub bounded_live_session: Option<BoundedLiveSessionMarker>,
    pub replay_from_block: Option<u64>,
    pub replay_to_block: Option<u64>,
    pub enforce_active: bool,
    pub accept_selectors: Vec<String>,
    /// Explicit prior-active selector set from `MEV_ACCEPTANCE_ORIG_ACTIVE` (matching TS `!== undefined`).
    pub accept_orig_active: Option<BTreeSet<String>>,
    /// Optional 100-block logs fixture directory for `accept` Rule 4 (`None` in live/replay).
    pub accept_recent_100b_logs_fixture: Option<PathBuf>,
    pub sql_live_input_path: Option<PathBuf>,
    pub sql_live_input_sha256: Option<String>,
    pub touch_bindings_path: Option<PathBuf>,
    pub touch_bindings_sha256: Option<String>,
    pub claim_bindings_path: Option<PathBuf>,
    pub claim_bindings_sha256: Option<String>,
    pub claim_touch_bindings_path: Option<PathBuf>,
    pub claim_touch_bindings_sha256: Option<String>,
    pub beacon_sse_url: String,
    pub reth_ws_url: String,
    pub rpc_url: Option<String>,
    pub fresh_prices: bool,
    pub anchor_block: u64,
    pub max_hops: u32,
    pub source_profiles: SourceExecutionProfileTable,
    pub bribe_bps: u32,
    pub bribe_gas_basis: BribeGasBasis,
    pub profit_mode: ProfitModeKind,
    pub state_stream_eval_timeout_ms: u64,
    pub state_stream_slot_cutoff_grace_ms: u64,
    pub state_stream_max_probe_edges: u32,
    pub state_stream_max_replacements_per_block: u32,
    pub state_stream_max_maker_slots: usize,
    pub ofa_target_block_span: u64,
    pub state_stream_min_bid_step_bps: u32,
    pub state_stream_min_bid_step_wei: U256,
    pub backrun_gas_used: u64,
    pub runtime_commit: Option<String>,
    pub verify_ready_only: bool,
    pub json_output: bool,
    pub hold_for_signal_ms: Option<u64>,
    pub stage7a_smoke: bool,
    pub family_selector_overrides: BTreeMap<String, bool>,
}

impl ResolvedRuntimeConfig {
    /// Emits a desensitized JSON audit bag capturing all resolved economic, Ready, and replay switches.
    pub fn audit_summary_json(&self) -> serde_json::Value {
        let mut val = serde_json::json!({
            "mode": format!("{:?}", self.entry_mode),
            "dryRun": self.dry_run,
            "broadcastEnabled": self.broadcast_enabled,
            "replayTiming": format!("{:?}", self.replay_timing),
            "replayExecutionMode": format!("{:?}", self.replay_execution_mode),
            "runtimeSource": format!("{:?}", self.runtime_source),
            "diagnosticOverrides": self.diagnostic_overrides,
            "hasVenuesRoot": self.venues_root.is_some(),
            "hasExpectedReleaseSha256": self.expected_release_sha256.is_some(),
            "allowUnpinnedRelease": self.allow_unpinned_release,
            "hasInputJournal": self.input_journal_path.is_some(),
            "hasL0CacheDir": self.l0_cache_dir.is_some(),
            "replayDiscipline": self.replay_discipline.as_str(),
            "maxBlocks": self.max_blocks,
            "hasMdbxPath": self.mdbx_path.is_some(),
            "enabledStreams": self.enabled_streams.iter().map(|s| format!("{s:?}")).collect::<Vec<_>>(),
            "enabledChannels": self.enabled_channels.iter().map(|c| format!("{c:?}")).collect::<Vec<_>>(),
            "hasBoundedLiveSession": self.bounded_live_session.is_some(),
            "hasBoundedLiveSessionPath": self.bounded_live_session_path.is_some(),
            "hasTouchBindings": self.touch_bindings_path.is_some() || self.touch_bindings_sha256.is_some(),
            "hasClaimBindings": self.claim_bindings_path.is_some() || self.claim_bindings_sha256.is_some(),
            "hasClaimTouchBindings": self.claim_touch_bindings_path.is_some() || self.claim_touch_bindings_sha256.is_some(),
            "hasRpcUrl": self.rpc_url.is_some(),
            "freshPrices": self.fresh_prices,
            "maxHops": self.max_hops,
            "sourceProfiles": self.source_profiles,
            "bribeBps": self.bribe_bps,
            "bribeGasBasis": format!("{:?}", self.bribe_gas_basis),
            "profitMode": self.profit_mode.as_str(),
            "stateStreamMaxProbeEdges": self.state_stream_max_probe_edges,
            "stateStreamMaxReplacementsPerBlock": self.state_stream_max_replacements_per_block,
            "stateStreamMinBidStepBps": self.state_stream_min_bid_step_bps,
            "stateStreamMinBidStepWei": self.state_stream_min_bid_step_wei.to_string(),
            "backrunGasUsed": self.backrun_gas_used,
        });
        if let Some(obj) = val.as_object_mut() {
            obj.insert(
                "stateStreamMaxMakerSlots".to_string(),
                serde_json::json!(self.state_stream_max_maker_slots),
            );
            obj.insert(
                "ofaTargetBlockSpan".to_string(),
                serde_json::json!(self.ofa_target_block_span),
            );
        }
        val
    }
}

struct SharedResolvedFields {
    run_dir: PathBuf,
    chain_id: u64,
    expected_release_sha256: Option<String>,
    allow_unpinned_release: bool,
    safety_config: LiveSafetyConfig,
    max_hops: u32,
    source_profiles: SourceExecutionProfileTable,
    bribe_bps: u32,
    bribe_gas_basis: BribeGasBasis,
    profit_mode: ProfitModeKind,
    eval_timeout_ms: u64,
    slot_cutoff_grace_ms: u64,
    max_probe_edges: u32,
    max_replacements_per_block: u32,
    state_stream_max_maker_slots: usize,
    ofa_target_block_span: u64,
    min_bid_step_bps: u32,
    min_bid_step_wei: U256,
    backrun_gas_used: u64,
}

fn non_empty(v: Option<String>) -> Option<String> {
    v.and_then(|s| {
        let t = s.trim();
        if t.is_empty() {
            None
        } else {
            Some(t.to_string())
        }
    })
}

fn parse_bool_strict(name: &str, raw: &str) -> Result<bool, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "on" | "yes" => Ok(true),
        "0" | "false" | "off" | "no" => Ok(false),
        other => Err(format!("invalid boolean {name}='{other}' (expected 0|1|true|false)")),
    }
}

fn parse_u64_strict(name: &str, raw: &str) -> Result<u64, String> {
    raw.trim()
        .parse::<u64>()
        .map_err(|_| format!("invalid integer {name}='{raw}'"))
}

fn parse_u32_strict(name: &str, raw: &str) -> Result<u32, String> {
    raw.trim()
        .parse::<u32>()
        .map_err(|_| format!("invalid integer {name}='{raw}'"))
}

fn parse_u256_strict(name: &str, raw: &str) -> Result<U256, String> {
    let trimmed = raw.trim();
    if let Some(hex_body) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        U256::from_str_radix(hex_body, 16)
            .map_err(|_| format!("invalid hex U256 {name}='{raw}'"))
    } else {
        U256::from_str_radix(trimmed, 10)
            .map_err(|_| format!("invalid decimal U256 {name}='{raw}'"))
    }
}

fn parse_eth_to_wei_strict(name: &str, raw: &str) -> Result<U256, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return Err(format!("invalid ETH amount {name}='{raw}'"));
    }
    let parts: Vec<&str> = trimmed.split('.').collect();
    if parts.len() > 2 {
        return Err(format!("invalid ETH decimal {name}='{raw}'"));
    }
    let whole_str = if parts[0].is_empty() { "0" } else { parts[0] };
    let frac_str = if parts.len() == 2 { parts[1] } else { "" };
    if !whole_str.bytes().all(|b| b.is_ascii_digit())
        || !frac_str.bytes().all(|b| b.is_ascii_digit())
        || frac_str.len() > 18
    {
        return Err(format!("invalid ETH amount {name}='{raw}'"));
    }
    let whole = U256::from_str_radix(whole_str, 10)
        .map_err(|_| format!("overflow in {name}='{raw}'"))?;
    let mut padded_frac = String::with_capacity(18);
    padded_frac.push_str(frac_str);
    while padded_frac.len() < 18 {
        padded_frac.push('0');
    }
    let frac = U256::from_str_radix(&padded_frac, 10)
        .map_err(|_| format!("overflow in {name}='{raw}'"))?;
    let ten18 = U256::from(1_000_000_000_000_000_000u128);
    whole
        .checked_mul(ten18)
        .and_then(|w| w.checked_add(frac))
        .ok_or_else(|| format!("overflow in {name}='{raw}'"))
}

fn parse_sha256_strict(name: &str, raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let body = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    if body.len() != 64 || !body.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!(
            "invalid 64-hex SHA-256 digest for {name}='{raw}'"
        ));
    }
    Ok(body.to_ascii_lowercase())
}

fn parse_address_strict(name: &str, raw: &str) -> Result<Address, String> {
    let addr: Address = raw
        .trim()
        .parse()
        .map_err(|_| format!("invalid 20-byte hex address {name}='{raw}'"))?;
    if addr == Address::ZERO {
        return Err(format!("zero address forbidden for {name}"));
    }
    Ok(addr)
}

fn parse_family_selector_overrides(env: &dyn EnvSource) -> Result<BTreeMap<String, bool>, String> {
    let mut out = BTreeMap::new();
    for (k, v) in env.keys_with_prefix("SEARCHER_FAMILY_SELECTOR_") {
        if let Some(hex) = k
            .strip_prefix("SEARCHER_FAMILY_SELECTOR_")
            .and_then(|r| r.strip_suffix("_ENABLED"))
        {
            if hex.len() != 8 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(format!("invalid selector activation env var '{k}'"));
            }
            let enabled = parse_bool_strict(&k, &v)?;
            out.insert(format!("0x{}", hex.to_ascii_lowercase()), enabled);
        }
    }
    Ok(out)
}

fn validate_live_backend(env: &dyn EnvSource) -> Result<(), String> {
    if let Some(backend) = non_empty(env.get("SEARCHER_LIVE_BACKEND")) {
        if !backend.eq_ignore_ascii_case("rpc") {
            return Err(format!(
                "Invalid SEARCHER_LIVE_BACKEND='{backend}' (only 'rpc' is supported in pure-Rust runtime)"
            ));
        }
    }
    Ok(())
}

fn validate_blind_audit_env(env: &dyn EnvSource, dry_run: bool) -> Result<(), String> {
    let blind_audit = match non_empty(env.get("SEARCHER_BLIND_RAW_AUDIT")) {
        Some(v) => parse_bool_strict("SEARCHER_BLIND_RAW_AUDIT", &v)?,
        None => false,
    };
    if blind_audit && !dry_run {
        return Err("SEARCHER_BLIND_RAW_AUDIT=1 requires dry-run mode (SEARCHER_DRY_RUN=1)".to_string());
    }
    let base_rpc = non_empty(env.get("SEARCHER_BLIND_BASE_PRICING_RPC_URL"));
    if base_rpc.is_some() && !blind_audit {
        return Err(
            "SEARCHER_BLIND_BASE_PRICING_RPC_URL is replay/blind-audit only (requires SEARCHER_BLIND_RAW_AUDIT=1)"
                .to_string(),
        );
    }
    if let Some(cache_path) = non_empty(env.get("SEARCHER_BLIND_BASE_PRICING_CACHE_PATH")) {
        if !blind_audit || base_rpc.is_none() || !Path::new(&cache_path).is_absolute() {
            return Err(
                "SEARCHER_BLIND_BASE_PRICING_CACHE_PATH requires SEARCHER_BLIND_RAW_AUDIT=1, SEARCHER_BLIND_BASE_PRICING_RPC_URL, and an absolute path"
                    .to_string(),
            );
        }
    }
    Ok(())
}

pub const ALL_ORDERFLOW_STREAMS: [OrderflowStreamKind; 6] = [
    OrderflowStreamKind::StateStream,
    OrderflowStreamKind::PublicMempool,
    OrderflowStreamKind::MevBlocker,
    OrderflowStreamKind::Servo,
    OrderflowStreamKind::MevShare,
    OrderflowStreamKind::Claim,
];

pub const ALL_LIVE_CHANNELS: [WaveChannelKind; 4] = [
    WaveChannelKind::BuilderBundle,
    WaveChannelKind::MevShare,
    WaveChannelKind::MevBlocker,
    WaveChannelKind::Servo,
];

/// Parses comma-separated `--streams` (`state-stream,mempool,mev-blocker,servo,mev-share,claim`) fail-closed.
pub fn parse_enabled_streams_strict(raw: &str) -> Result<Vec<OrderflowStreamKind>, String> {
    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    for part in raw.split(',') {
        let token = part.trim().to_ascii_lowercase();
        if token.is_empty() {
            continue;
        }
        let kind = match token.as_str() {
            "state-stream" | "state_stream" => OrderflowStreamKind::StateStream,
            "mempool" | "public-mempool" | "public_mempool" => OrderflowStreamKind::PublicMempool,
            "mev-blocker" | "mev_blocker" => OrderflowStreamKind::MevBlocker,
            "servo" => OrderflowStreamKind::Servo,
            "mev-share" | "mev_share" => OrderflowStreamKind::MevShare,
            "claim" => OrderflowStreamKind::Claim,
            other => {
                return Err(format!(
                    "Invalid --streams entry '{other}' (expected state-stream | mempool | mev-blocker | servo | mev-share | claim)"
                ));
            }
        };
        if seen.insert(kind) {
            out.push(kind);
        }
    }
    if out.is_empty() {
        return Err("--streams must specify at least one valid orderflow stream".to_string());
    }
    Ok(out)
}

/// Parses comma-separated `--channels` (`builder-bundle,mev-share,mev-blocker,servo`) fail-closed.
pub fn parse_enabled_channels_strict(
    raw: &str,
    dry_run: bool,
) -> Result<Vec<WaveChannelKind>, String> {
    let mut out = Vec::new();
    let mut seen = Vec::new();
    for part in raw.split(',') {
        let token = part.trim().to_ascii_lowercase();
        if token.is_empty() {
            continue;
        }
        let kind = match token.as_str() {
            "builder-bundle" | "builder_bundle" | "builder" => WaveChannelKind::BuilderBundle,
            "mev-share" | "mev_share" => WaveChannelKind::MevShare,
            "mev-blocker" | "mev_blocker" => WaveChannelKind::MevBlocker,
            "servo" => WaveChannelKind::Servo,
            "dry-run" | "dry_run" => {
                if !dry_run {
                    return Err(
                        "Invalid --channels entry 'dry-run' when --broadcast is enabled".to_string(),
                    );
                }
                WaveChannelKind::DryRun
            }
            other => {
                return Err(format!(
                    "Invalid --channels entry '{other}' (expected builder-bundle | mev-share | mev-blocker | servo)"
                ));
            }
        };
        if !seen.contains(&kind) {
            seen.push(kind);
            out.push(kind);
        }
    }
    if out.is_empty() {
        return Err("--channels must specify at least one valid submission channel".to_string());
    }
    Ok(out)
}

fn validate_endpoint_scheme(name: &str, url: &str, allowed_schemes: &[&str]) -> Result<String, String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err(format!("{name} must not be empty"));
    }
    let lower = trimmed.to_ascii_lowercase();
    if !allowed_schemes.iter().any(|s| lower.starts_with(s)) {
        return Err(format!(
            "invalid {name} scheme in '{trimmed}' (expected one of {})",
            allowed_schemes.join(" | ")
        ));
    }
    Ok(trimmed.to_string())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BoundedLiveSessionJson {
    session_id: String,
    max_blocks: u64,
    max_spend_wei: String,
    expires_at_ms: u64,
    armed: bool,
}

fn load_bounded_live_session_marker(path: &Path) -> Result<BoundedLiveSessionMarker, String> {
    let bytes = fs::read(path).map_err(|e| {
        format!(
            "Stage 6.5 bounded live session marker '{}' unreadable: {e}",
            path.display()
        )
    })?;
    let raw: BoundedLiveSessionJson = serde_json::from_slice(&bytes).map_err(|e| {
        format!(
            "Stage 6.5 bounded live session marker '{}' invalid JSON: {e}",
            path.display()
        )
    })?;
    let max_spend_wei = parse_u256_strict("boundedLiveSession.maxSpendWei", &raw.max_spend_wei)?;
    Ok(BoundedLiveSessionMarker {
        session_id: raw.session_id,
        max_blocks: raw.max_blocks,
        max_spend_wei,
        expires_at_ms: raw.expires_at_ms,
        armed: raw.armed,
    })
}

#[derive(Default)]
struct SafetyOverrideInputs<'a> {
    coinbase_tipper: Option<&'a str>,
    max_single_tx_eth: Option<&'a str>,
    min_owner_eth: Option<&'a str>,
    max_gas_gwei: Option<u64>,
    min_net_profit_wei: Option<&'a str>,
}

fn resolve_shared_fields(
    entry_mode: EntryMode,
    common: &CommonBootstrapArgs,
    explicit_run_dir_fallback: Option<PathBuf>,
    dry_run: bool,
    broadcast_enabled: bool,
    safety_overrides: SafetyOverrideInputs<'_>,
    env: &dyn EnvSource,
) -> Result<SharedResolvedFields, String> {
    validate_live_backend(env)?;
    validate_blind_audit_env(env, dry_run)?;

    let run_dir = common
        .run_dir
        .clone()
        .or(explicit_run_dir_fallback)
        .or_else(|| non_empty(env.get("SEARCHER_LOCKED_LIVE_RUN_DIR")).map(PathBuf::from))
        .ok_or_else(|| {
            "missing required --run-dir (or --out-dir / SEARCHER_LOCKED_LIVE_RUN_DIR)".to_string()
        })?;

    let chain_id = match common.chain_id {
        Some(id) => id,
        None => match non_empty(env.get("SEARCHER_CHAIN_ID")) {
            Some(v) => parse_u64_strict("SEARCHER_CHAIN_ID", &v)?,
            None => 1,
        },
    };
    if chain_id == 0 {
        return Err("chain_id must be > 0".to_string());
    }

    let expected_release_sha256 = match non_empty(common.expected_release_sha256.clone())
        .or_else(|| non_empty(env.get("MEV_EXPECTED_RELEASE_SHA256")))
    {
        Some(raw) => Some(parse_sha256_strict(
            "--expected-release-sha256/MEV_EXPECTED_RELEASE_SHA256",
            &raw,
        )?),
        None => None,
    };
    let allow_unpinned_release = common.allow_unpinned_release;

    let max_hops = match common.max_hops {
        Some(h) => h,
        None => match non_empty(env.get("SEARCHER_BLOCKSCAN_MAX_HOPS")) {
            Some(v) => parse_u32_strict("SEARCHER_BLOCKSCAN_MAX_HOPS", &v)?,
            None => 6,
        },
    };
    if !(2..=6).contains(&max_hops) {
        return Err(format!(
            "max_hops={max_hops} out of allowed range 2..=6"
        ));
    }

    let bribe_bps = match non_empty(env.get("SEARCHER_BRIBE_BPS")) {
        Some(v) => parse_u32_strict("SEARCHER_BRIBE_BPS", &v)?,
        None => 9_900,
    };
    if bribe_bps > 10_000 {
        return Err(format!("SEARCHER_BRIBE_BPS={bribe_bps} exceeds 10000"));
    }

    let bribe_gas_basis = match non_empty(env.get("SEARCHER_BRIBE_GAS_BASIS")) {
        Some(v) => BribeGasBasis::parse_strict(&v)?,
        None => BribeGasBasis::Measured,
    };

    let profit_mode = match common.profit_mode.as_deref() {
        Some(v) => ProfitModeKind::parse_strict(v)?,
        None => match non_empty(env.get("SEARCHER_BLOCKSCAN_PROFIT_MODE")) {
            Some(v) => ProfitModeKind::parse_strict(&v)?,
            None => ProfitModeKind::PositiveEv,
        },
    };

    let explicit_ss_eval_timeout = non_empty(env.get("SEARCHER_STATE_STREAM_EVAL_TIMEOUT_MS"));
    let mut eval_timeout_ms = match explicit_ss_eval_timeout.as_deref() {
        Some(v) => parse_u64_strict("SEARCHER_STATE_STREAM_EVAL_TIMEOUT_MS", v)?,
        None => 280,
    };
    if eval_timeout_ms == 0 {
        return Err("SEARCHER_STATE_STREAM_EVAL_TIMEOUT_MS must be > 0".to_string());
    }

    // Unified table-driven per-source execution profiles (`C13-2`).
    // Precedence:
    // 1. Canonical defaults (`StateStream`: 3 hops; `BlockScan`/`PublicMempool`/`MevShare`/`Servo`/`MevBlocker`/`Claim`: 6 hops).
    // 2. Legacy overrides: explicit CLI `--max-hops` sets uniform `max_hops` across all 7 sources;
    //    `SEARCHER_BLOCKSCAN_MAX_HOPS` adjusts only `BlockScan`; `SEARCHER_STATE_STREAM_EVAL_TIMEOUT_MS`
    //    adjusts `StateStream.eval_budget_ms`.
    // 3. Explicit per-source `SEARCHER_<SRC>_*` env overrides (`apply_env_overrides`) win over defaults & legacy vars.
    let mut source_profiles = SourceExecutionProfileTable::default();
    if let Some(h) = common.max_hops {
        source_profiles = source_profiles.with_uniform_max_hops(h as usize);
    } else if let Some(v) = non_empty(env.get("SEARCHER_BLOCKSCAN_MAX_HOPS")) {
        let parsed = parse_u32_strict("SEARCHER_BLOCKSCAN_MAX_HOPS", &v)?;
        let mut block_scan_profile = source_profiles.profile_for(OpportunitySource::BlockScan);
        block_scan_profile.max_hops = parsed as usize;
        source_profiles.set_profile(OpportunitySource::BlockScan, block_scan_profile);
    }
    if explicit_ss_eval_timeout.is_some() {
        let mut ss_profile = source_profiles.profile_for(OpportunitySource::StateStream);
        ss_profile.eval_budget_ms = eval_timeout_ms;
        source_profiles.set_profile(OpportunitySource::StateStream, ss_profile);
    }
    let searcher_env_map: BTreeMap<String, String> =
        env.keys_with_prefix("SEARCHER_").into_iter().collect();
    source_profiles.apply_env_overrides(&searcher_env_map)?;
    if explicit_ss_eval_timeout.is_none() {
        eval_timeout_ms = source_profiles
            .profile_for(OpportunitySource::StateStream)
            .eval_budget_ms;
    }

    let slot_cutoff_grace_ms = match non_empty(env.get("SEARCHER_STATE_STREAM_SLOT_CUTOFF_GRACE_MS")) {
        Some(v) => parse_u64_strict("SEARCHER_STATE_STREAM_SLOT_CUTOFF_GRACE_MS", &v)?,
        None => 3_500,
    };

    let max_probe_edges = match non_empty(env.get("SEARCHER_STATE_STREAM_MAX_PROBE_EDGES")) {
        Some(v) => {
            let parsed = parse_u32_strict("SEARCHER_STATE_STREAM_MAX_PROBE_EDGES", &v)?;
            if parsed == 0 {
                return Err(
                    "SEARCHER_STATE_STREAM_MAX_PROBE_EDGES must be > 0 (default 400)".to_string(),
                );
            }
            parsed
        }
        None => u32::try_from(mev_core::r2_overlay::DEFAULT_MAX_R2_PROBE_EDGES).unwrap_or(400),
    };

    let max_replacements_per_block =
        match non_empty(env.get("SEARCHER_STATE_STREAM_MAX_REPLACEMENTS_PER_BLOCK")) {
            Some(v) => parse_u32_strict("SEARCHER_STATE_STREAM_MAX_REPLACEMENTS_PER_BLOCK", &v)?,
            None => 16,
        };

    let state_stream_max_maker_slots =
        match non_empty(env.get("SEARCHER_STATE_STREAM_MAX_MAKER_SLOTS")) {
            Some(v) => {
                let parsed = parse_u32_strict("SEARCHER_STATE_STREAM_MAX_MAKER_SLOTS", &v)?;
                if !(1..=2).contains(&parsed) {
                    return Err(format!(
                        "SEARCHER_STATE_STREAM_MAX_MAKER_SLOTS={parsed} out of valid range 1..=2 (default 2)"
                    ));
                }
                parsed as usize
            }
            None => 2usize,
        };

    let ofa_target_block_span = match non_empty(env.get("SEARCHER_OFA_TARGET_BLOCK_SPAN")) {
        Some(v) => {
            let parsed = parse_u64_strict("SEARCHER_OFA_TARGET_BLOCK_SPAN", &v)?;
            clamp_ofa_target_block_span(parsed)
        }
        None => DEFAULT_OFA_TARGET_BLOCK_SPAN,
    };

    let min_bid_step_bps = match non_empty(env.get("SEARCHER_STATE_STREAM_MIN_BID_STEP_BPS")) {
        Some(v) => parse_u32_strict("SEARCHER_STATE_STREAM_MIN_BID_STEP_BPS", &v)?,
        None => 500,
    };
    if min_bid_step_bps > 10_000 {
        return Err(format!(
            "SEARCHER_STATE_STREAM_MIN_BID_STEP_BPS={min_bid_step_bps} exceeds 10000"
        ));
    }

    let min_bid_step_wei = match non_empty(env.get("SEARCHER_STATE_STREAM_MIN_BID_STEP_WEI")) {
        Some(v) => parse_u256_strict("SEARCHER_STATE_STREAM_MIN_BID_STEP_WEI", &v)?,
        None => U256::from(5_000_000_000_000u128),
    };

    let backrun_gas_used = match non_empty(env.get("SEARCHER_BACKRUN_GAS_USED")) {
        Some(v) => parse_u64_strict("SEARCHER_BACKRUN_GAS_USED", &v)?,
        None => 12_000_000,
    };
    if backrun_gas_used == 0 {
        return Err("SEARCHER_BACKRUN_GAS_USED must be > 0".to_string());
    }

    let executor_raw = common
        .botvm_address
        .clone()
        .or_else(|| common.executor.clone())
        .or_else(|| non_empty(env.get("BOTVM_ADDRESS")))
        .unwrap_or_else(|| CANONICAL_DRY_RUN_EXECUTOR.to_string());
    let executor_address = parse_address_strict("BOTVM_ADDRESS/--botvm-address", &executor_raw)?;

    let owner_raw = common
        .botvm_owner
        .clone()
        .or_else(|| common.wallet.clone())
        .or_else(|| non_empty(env.get("BOTVM_OWNER")))
        .unwrap_or_else(|| CANONICAL_DRY_RUN_OWNER.to_string());
    let owner_address = parse_address_strict("BOTVM_OWNER/--botvm-owner", &owner_raw)?;

    let tipper_raw = safety_overrides
        .coinbase_tipper
        .map(str::to_string)
        .or_else(|| non_empty(env.get("SEARCHER_COINBASE_TIPPER_ADDRESS")));
    if broadcast_enabled && tipper_raw.is_none() {
        return Err(
            "Stage 6.5 broadcast guard: --coinbase-tipper or SEARCHER_COINBASE_TIPPER_ADDRESS is required when --broadcast is enabled"
                .to_string(),
        );
    }
    let tipper_str = tipper_raw.unwrap_or_else(|| CANONICAL_DRY_RUN_TIPPER.to_string());
    let tipper_address = parse_address_strict("coinbase_tipper_address", &tipper_str)?;
    if broadcast_enabled && tipper_str.eq_ignore_ascii_case(CANONICAL_DRY_RUN_TIPPER) {
        return Err(
            "Stage 6.5 broadcast guard: placeholder dry-run coinbase tipper address is forbidden when --broadcast is enabled"
                .to_string(),
        );
    }

    let max_single_tx_eth_wei = match safety_overrides
        .max_single_tx_eth
        .map(str::to_string)
        .or_else(|| non_empty(env.get("MEV_LIVE_MAX_WALLET_ETH")))
    {
        Some(v) => parse_eth_to_wei_strict("MEV_LIVE_MAX_WALLET_ETH/--max-single-tx-eth", &v)?,
        None => U256::from(1_000_000_000_000_000_000u128),
    };
    let min_owner_eth_balance_wei = match safety_overrides
        .min_owner_eth
        .map(str::to_string)
        .or_else(|| non_empty(env.get("SEARCHER_MIN_OWNER_ETH")))
    {
        Some(v) => parse_eth_to_wei_strict("SEARCHER_MIN_OWNER_ETH/--min-owner-eth", &v)?,
        None => U256::from(100_000_000_000_000_000u128),
    };
    let max_gas_price_wei = match safety_overrides.max_gas_gwei {
        Some(gwei) => {
            if gwei == 0 {
                return Err("--max-gas-gwei must be > 0".to_string());
            }
            U256::from(gwei)
                .checked_mul(U256::from(1_000_000_000u64))
                .ok_or_else(|| "overflow in --max-gas-gwei".to_string())?
        }
        None => match non_empty(env.get("SEARCHER_MAX_GAS_GWEI")) {
            Some(v) => {
                let gwei = parse_u64_strict("SEARCHER_MAX_GAS_GWEI", &v)?;
                if gwei == 0 {
                    return Err("SEARCHER_MAX_GAS_GWEI must be > 0".to_string());
                }
                U256::from(gwei)
                    .checked_mul(U256::from(1_000_000_000u64))
                    .ok_or_else(|| "overflow in SEARCHER_MAX_GAS_GWEI".to_string())?
            }
            None => U256::from(100_000_000_000u128),
        },
    };
    let min_net_profit_wei = match safety_overrides
        .min_net_profit_wei
        .map(str::to_string)
        .or_else(|| non_empty(env.get("SEARCHER_BACKRUN_MIN_NET_WEI")))
    {
        Some(v) => parse_u256_strict("SEARCHER_BACKRUN_MIN_NET_WEI/--min-net-profit-wei", &v)?,
        None => U256::from(1_000_000_000_000u128),
    };

    let safety_config = LiveSafetyConfig {
        chain_id,
        dry_run,
        broadcast_enabled,
        max_single_tx_eth_wei,
        min_owner_eth_balance_wei,
        max_gas_price_wei,
        min_net_profit_wei,
        require_pending_bounded_live_session: entry_mode == EntryMode::Live && !dry_run,
        require_coinbase_tipper_deployed: true,
        enforce_standing_position_safety: true,
        require_trusted_metadata_for_wave: entry_mode == EntryMode::Live,
        executor_address,
        owner_address,
        coinbase_tipper_address: tipper_address,
        authorized_run_dir: run_dir.display().to_string(),
        protected_addresses: vec![executor_address],
    };
    safety_config
        .validate()
        .map_err(|e| format!("LiveSafetyConfig validation failed: {e}"))?;

    Ok(SharedResolvedFields {
        run_dir,
        chain_id,
        expected_release_sha256,
        allow_unpinned_release,
        safety_config,
        max_hops,
        source_profiles,
        bribe_bps,
        bribe_gas_basis,
        profit_mode,
        eval_timeout_ms,
        slot_cutoff_grace_ms,
        max_probe_edges,
        max_replacements_per_block,
        state_stream_max_maker_slots,
        ofa_target_block_span,
        min_bid_step_bps,
        min_bid_step_wei,
        backrun_gas_used,
    })
}

/// Resolves & fail-closed validates `mev-searcher live` arguments + `SEARCHER_*` env vars.
pub fn resolve_live_config(args: &LiveArgs, env: &dyn EnvSource) -> Result<ResolvedRuntimeConfig, String> {
    // ZERO silent defaults on critical live safety switch (`dry_run` vs `broadcast`):
    let env_dry_run = match non_empty(env.get("SEARCHER_DRY_RUN")) {
        Some(v) => Some(parse_bool_strict("SEARCHER_DRY_RUN", &v)?),
        None => None,
    };
    let env_submit = match non_empty(env.get("SEARCHER_SUBMIT")) {
        Some(v) => Some(parse_bool_strict("SEARCHER_SUBMIT", &v)?),
        None => None,
    };
    let env_blockscan_submit = match non_empty(env.get("SEARCHER_BLOCKSCAN_SUBMIT")) {
        Some(v) => Some(parse_bool_strict("SEARCHER_BLOCKSCAN_SUBMIT", &v)?),
        None => None,
    };

    if args.dry_run && args.broadcast {
        return Err("contradictory live switches: --dry-run and --broadcast cannot both be set".to_string());
    }
    let dry_run = if args.dry_run {
        if env_dry_run == Some(false) {
            return Err("contradictory live switches: --dry-run conflicts with SEARCHER_DRY_RUN=0".to_string());
        }
        true
    } else if args.broadcast {
        if env_dry_run == Some(true) {
            return Err("contradictory live switches: --broadcast conflicts with SEARCHER_DRY_RUN=1".to_string());
        }
        false
    } else if let Some(v) = env_dry_run {
        v
    } else {
        return Err(
            "fail-closed live guard: missing required critical switch --dry-run or SEARCHER_DRY_RUN=1|0 (zero silent defaults)"
                .to_string(),
        );
    };

    let broadcast_enabled = args.broadcast
        || (!dry_run && (env_submit == Some(true) || env_blockscan_submit == Some(true)));
    if !dry_run && !broadcast_enabled {
        return Err(
            "fail-closed live guard: SEARCHER_DRY_RUN=0 without --broadcast or SEARCHER_SUBMIT=1 is ambiguous; pass --dry-run or Stage-6.5-gated --broadcast"
                .to_string(),
        );
    }

    if args.fresh_prices && args.no_fresh_prices {
        return Err("contradictory live flags: --fresh-prices and --no-fresh-prices cannot both be set".to_string());
    }
    let fresh_prices = if let Some(ref src) = args.blockscan_pricing_source {
        match src.trim().to_ascii_lowercase().as_str() {
            "fresh-prices" => {
                if args.no_fresh_prices {
                    return Err(
                        "contradictory live flags: --no-fresh-prices conflicts with --blockscan-pricing-source=fresh-prices"
                            .to_string(),
                    );
                }
                true
            }
            "shared-live-journal" | "live-continuation" => {
                if args.fresh_prices {
                    return Err(format!(
                        "contradictory live flags: --fresh-prices conflicts with --blockscan-pricing-source={src}"
                    ));
                }
                false
            }
            other => {
                return Err(format!(
                    "Invalid --blockscan-pricing-source '{other}' (expected fresh-prices | shared-live-journal | live-continuation)"
                ));
            }
        }
    } else if args.no_fresh_prices {
        false
    } else {
        // Default `--fresh-prices` (clean cold start over local MDBX, 0 CU) for Wave R4 `live`.
        true
    };

    let enabled_streams = match non_empty(args.streams.clone())
        .or_else(|| non_empty(env.get("SEARCHER_STREAMS")))
    {
        Some(raw) => parse_enabled_streams_strict(&raw)?,
        None => ALL_ORDERFLOW_STREAMS.to_vec(),
    };
    let enabled_channels = match non_empty(args.channels.clone())
        .or_else(|| non_empty(env.get("SEARCHER_CHANNELS")))
    {
        Some(raw) => parse_enabled_channels_strict(&raw, dry_run)?,
        None => ALL_LIVE_CHANNELS.to_vec(),
    };

    let shared = resolve_shared_fields(
        EntryMode::Live,
        &args.common,
        None,
        dry_run,
        broadcast_enabled,
        SafetyOverrideInputs {
            coinbase_tipper: args.coinbase_tipper.as_deref(),
            max_single_tx_eth: args.max_single_tx_eth.as_deref(),
            min_owner_eth: args.min_owner_eth.as_deref(),
            max_gas_gwei: args.max_gas_gwei,
            min_net_profit_wei: args.min_net_profit_wei.as_deref(),
        },
        env,
    )?;

    let ready_dir = args
        .common
        .ready_dir
        .clone()
        .or_else(|| non_empty(env.get("SEARCHER_READY_ROOT")).map(PathBuf::from));
    let release_dir = args
        .common
        .release_dir
        .clone()
        .or_else(|| non_empty(env.get("SEARCHER_DELEGATED_RELEASE_DIR")).map(PathBuf::from));
    let acceptance_root = args.common.acceptance_root.clone().or_else(|| {
        non_empty(env.get("SEARCHER_PROTOCOL_ACCEPTANCE_ROOT")).map(PathBuf::from)
    });

    // P0-15: `live` mode strictly requires an external `--expected-release-sha256` /
    // `MEV_EXPECTED_RELEASE_SHA256` identity lock and ALWAYS forbids `--allow-unpinned-release`!
    if shared.allow_unpinned_release {
        return Err(
            "fail-closed sealed identity guard (P0-15): `live` mode forbids --allow-unpinned-release; pass --expected-release-sha256 or MEV_EXPECTED_RELEASE_SHA256"
                .to_string(),
        );
    }
    if shared.expected_release_sha256.is_none() {
        return Err(
            "fail-closed sealed identity guard (P0-15): `live` mode requires external --expected-release-sha256 or MEV_EXPECTED_RELEASE_SHA256"
                .to_string(),
        );
    }

    let clock: Arc<dyn RuntimeClock> = Arc::new(SystemClock);
    let bounded_live_session_path = args
        .bounded_live_session
        .clone()
        .or_else(|| non_empty(env.get("SEARCHER_LIVE_SESSION_PATH")).map(PathBuf::from));
    let mut bounded_live_session = None;

    if broadcast_enabled {
        // Strict Stage 6.5 fail-closed broadcast gate:
        // 1. Sealed release/ready directory required
        if ready_dir.is_none() && release_dir.is_none() {
            return Err(
                "Stage 6.5 broadcast guard: --broadcast requires sealed --release-dir or --ready-dir"
                    .to_string(),
            );
        }
        // 2. Explicit Stage 6.5 arm switch required
        let env_armed = match non_empty(env.get("SEARCHER_LIVE_BROADCAST_ARMED")) {
            Some(v) => parse_bool_strict("SEARCHER_LIVE_BROADCAST_ARMED", &v)?,
            None => false,
        };
        if !args.confirm_stage65_broadcast && !env_armed {
            return Err(
                "Stage 6.5 broadcast guard: --broadcast requires explicit --confirm-stage65-broadcast or SEARCHER_LIVE_BROADCAST_ARMED=1"
                    .to_string(),
            );
        }
        // 3. Armed, unexpired bounded live session marker JSON required and verified via mev-submitter
        let session_path = bounded_live_session_path.as_ref().ok_or_else(|| {
            "Stage 6.5 broadcast guard: --broadcast requires --bounded-live-session <PATH> or SEARCHER_LIVE_SESSION_PATH"
                .to_string()
        })?;
        let marker = load_bounded_live_session_marker(session_path)?;
        assert_pending_bounded_live_session(
            &shared.safety_config,
            Some(&marker),
            clock.now_unix_ms(),
        )
        .map_err(|e| format!("Stage 6.5 broadcast guard: {e}"))?;
        bounded_live_session = Some(marker);
    } else if let Some(ref session_path) = bounded_live_session_path {
        if session_path.is_file() {
            bounded_live_session = Some(load_bounded_live_session_marker(session_path)?);
        }
    }

    let beacon_sse_raw = args
        .beacon_sse_url
        .clone()
        .or_else(|| non_empty(env.get("SEARCHER_BEACON_SSE_URL")))
        .unwrap_or_else(|| "http://127.0.0.1:5052/eth/v1/events?topics=head".to_string());
    let beacon_sse_url =
        validate_endpoint_scheme("--beacon-sse-url/SEARCHER_BEACON_SSE_URL", &beacon_sse_raw, &["http://", "https://"])?;

    let reth_ws_raw = args
        .reth_ws_url
        .clone()
        .or_else(|| non_empty(env.get("SEARCHER_LIVE_WS_URL")))
        .or_else(|| non_empty(env.get("MAINNET_WS_URL")))
        .unwrap_or_else(|| "ws://127.0.0.1:8546".to_string());
    let reth_ws_url =
        validate_endpoint_scheme("--reth-ws-url/SEARCHER_LIVE_WS_URL", &reth_ws_raw, &["ws://", "wss://"])?;

    let rpc_url = args
        .common
        .rpc_url
        .clone()
        .or_else(|| non_empty(env.get("SEARCHER_LIVE_RPC_URL")))
        .or_else(|| non_empty(env.get("MAINNET_RPC_URL")));

    let mdbx_path = args
        .mdbx_path
        .clone()
        .or_else(|| non_empty(env.get("SEARCHER_RETH_MDBX_PATH")).map(PathBuf::from))
        .or_else(|| non_empty(env.get("RETH_MDBX_PATH")).map(PathBuf::from));
    if args.max_blocks == Some(0) {
        return Err("invalid --max-blocks 0 (must be >= 1)".to_string());
    }

    let run_id = bounded_live_session
        .as_ref()
        .map(|s| s.session_id.clone())
        .or_else(|| non_empty(env.get("SEARCHER_LIVE_SESSION_ID")))
        .unwrap_or_else(|| format!("live-{}", mev_core::telemetry::new_run_uuid()));

    Ok(ResolvedRuntimeConfig {
        entry_mode: EntryMode::Live,
        run_dir: shared.run_dir,
        run_id,
        chain_id: shared.chain_id,
        dry_run,
        broadcast_enabled,
        safety_config: shared.safety_config,
        // Mandatory Live clock: `SystemClock`
        clock,
        replay_virtual_clock: None,
        replay_rebased_clock: None,
        input_journal_meta: None,
        replay_timing: ReplayTimingMode::Sequential,
        replay_execution_mode: ReplayExecutionMode::Production,
        runtime_source: RuntimeCodeSourceMode::Workspace,
        diagnostic_overrides: Vec::new(),
        ready_dir,
        release_dir,
        expected_release_sha256: shared.expected_release_sha256,
        allow_unpinned_release: shared.allow_unpinned_release,
        acceptance_root,
        venues_root: args.common.venues_root.clone(),
        input_journal_path: None,
        l0_cache_dir: None,
        replay_discipline: ReplayDiscipline::LiveEquivalent,
        max_blocks: args.max_blocks,
        seed_continuation_dir: None,
        mdbx_path,
        enabled_streams,
        enabled_channels,
        bounded_live_session_path,
        bounded_live_session,
        replay_from_block: None,
        replay_to_block: None,
        enforce_active: false,
        accept_selectors: Vec::new(),
        accept_orig_active: None,
        accept_recent_100b_logs_fixture: None,
        sql_live_input_path: non_empty(env.get("SEARCHER_SQL_LIVE_INPUT_PATH")).map(PathBuf::from),
        sql_live_input_sha256: non_empty(env.get("SEARCHER_SQL_LIVE_INPUT_SHA256")),
        touch_bindings_path: non_empty(env.get("SEARCHER_TOUCH_BINDINGS_PATH")).map(PathBuf::from),
        touch_bindings_sha256: non_empty(env.get("SEARCHER_TOUCH_BINDINGS_SHA256")),
        claim_bindings_path: non_empty(env.get("SEARCHER_CLAIM_BINDINGS_PATH")).map(PathBuf::from),
        claim_bindings_sha256: non_empty(env.get("SEARCHER_CLAIM_BINDINGS_SHA256")),
        claim_touch_bindings_path: non_empty(env.get("SEARCHER_CLAIM_TOUCH_BINDINGS_PATH"))
            .map(PathBuf::from),
        claim_touch_bindings_sha256: non_empty(env.get("SEARCHER_CLAIM_TOUCH_BINDINGS_SHA256")),
        beacon_sse_url,
        reth_ws_url,
        rpc_url,
        fresh_prices,
        anchor_block: 0,
        max_hops: shared.max_hops,
        source_profiles: shared.source_profiles,
        bribe_bps: shared.bribe_bps,
        bribe_gas_basis: shared.bribe_gas_basis,
        profit_mode: shared.profit_mode,
        state_stream_eval_timeout_ms: shared.eval_timeout_ms,
        state_stream_slot_cutoff_grace_ms: shared.slot_cutoff_grace_ms,
        state_stream_max_probe_edges: shared.max_probe_edges,
        state_stream_max_replacements_per_block: shared.max_replacements_per_block,
        state_stream_max_maker_slots: shared.state_stream_max_maker_slots,
        ofa_target_block_span: shared.ofa_target_block_span,
        state_stream_min_bid_step_bps: shared.min_bid_step_bps,
        state_stream_min_bid_step_wei: shared.min_bid_step_wei,
        backrun_gas_used: shared.backrun_gas_used,
        runtime_commit: non_empty(env.get("SEARCHER_RUNTIME_COMMIT")),
        verify_ready_only: args.common.verify_ready_only,
        json_output: args.common.json,
        hold_for_signal_ms: args.common.hold_for_signal_ms,
        stage7a_smoke: false,
        family_selector_overrides: parse_family_selector_overrides(env)?,
    })
}

/// Resolves & fail-closed validates `mev-searcher replay` arguments + `SEARCHER_*` env vars.
///
/// Cut 1 single-pipeline replay contract:
/// - Strictly reads `--input-journal <FILE|RUN_DIR>` (`input-journal.zst`), `--release <DIR>`,
///   and `--mode deterministic|wall-1x` (zero legacy `--tape-dir`, `--corpus-dir`,
///   `--replay-frames-dir`, `--orderflow-journal-dir`, `--package-b-state-fixture`,
///   `--seed-continuation-dir`, or silent fallback to `/opt/mev-cloud/golden-stage0/tapes/latest`).
/// - Replay clock start timestamp is ALWAYS derived from the `InputJournal`'s first record
///   `wall_ms` (wired in Phase 2 via `InputJournalReader` peek; never hardcoded).
pub fn resolve_replay_config(
    args: &ReplayArgs,
    env: &dyn EnvSource,
) -> Result<ResolvedRuntimeConfig, String> {
    // Replay is strictly 0-broadcast dry-run: reject contradictory live submit flags.
    if let Some(v) = non_empty(env.get("SEARCHER_DRY_RUN")) {
        if !parse_bool_strict("SEARCHER_DRY_RUN", &v)? {
            return Err("replay refuses SEARCHER_DRY_RUN=0 (replay is strictly dry-run)".to_string());
        }
    }
    if let Some(v) = non_empty(env.get("SEARCHER_SUBMIT")) {
        if parse_bool_strict("SEARCHER_SUBMIT", &v)? {
            return Err("replay refuses SEARCHER_SUBMIT=1 (replay never broadcasts)".to_string());
        }
    }

    let cli_mode = args.mode.unwrap_or(CliReplayMode::Deterministic);
    let replay_timing: ReplayTimingMode = cli_mode.into();
    let replay_discipline = match cli_mode {
        CliReplayMode::Deterministic => ReplayDiscipline::DeterministicParity,
        CliReplayMode::Wall1x => ReplayDiscipline::LiveEquivalent,
    };

    if let (Some(from_b), Some(to_b)) = (args.from_block, args.to_block) {
        if to_b < from_b {
            return Err(format!(
                "invalid block range: --to-block ({to_b}) < --from-block ({from_b})"
            ));
        }
    }
    if args.max_blocks == Some(0) {
        return Err("invalid --max-blocks 0 (must be >= 1)".to_string());
    }

    let common = CommonBootstrapArgs {
        run_dir: args.out_dir.clone(),
        chain_id: args.chain_id,
        rpc_url: args.reth_rpc_url.clone(),
        rpc_file: None,
        ready_dir: None,
        release_dir: args.release.clone(),
        expected_release_sha256: args.expected_release_sha256.clone(),
        allow_unpinned_release: args.allow_unpinned_release,
        acceptance_root: None,
        venues_root: args.venues_root.clone(),
        botvm_address: args.botvm_address.clone(),
        botvm_owner: args.botvm_owner.clone(),
        botvm_code_override: None,
        executor: None,
        wallet: None,
        profit_mode: None,
        max_hops: args.max_hops,
        weth_input: None,
        json: args.json,
        verify_ready_only: args.verify_ready_only,
        hold_for_signal_ms: args.hold_for_signal_ms,
    };

    let shared = resolve_shared_fields(
        EntryMode::Replay,
        &common,
        args.out_dir.clone(),
        true,
        false,
        SafetyOverrideInputs::default(),
        env,
    )?;

    let release_dir = args
        .release
        .clone()
        .or_else(|| non_empty(env.get("SEARCHER_DELEGATED_RELEASE_DIR")).map(PathBuf::from))
        .or_else(|| non_empty(env.get("SEARCHER_READY_ROOT")).map(PathBuf::from));

    // Resolve `--input-journal`: accepts either a direct `.zst` file or a run directory containing
    // `input-journal.zst`. Required for real replay runs (optional only for `--stage7a-smoke` or
    // `--verify-ready-only`).
    let (input_journal_path, input_journal_meta) = match args.input_journal.as_ref() {
        Some(p) => {
            let resolved = if p.is_dir() {
                p.join(INPUT_JOURNAL_FILENAME)
            } else {
                p.clone()
            };
            if !resolved.is_file() {
                return Err(format!(
                    "--input-journal file does not exist: {}",
                    resolved.display()
                ));
            }
            let meta = InputJournalReader::peek_metadata(&resolved).map_err(|e| {
                format!(
                    "peek --input-journal metadata '{}': {e}",
                    resolved.display()
                )
            })?;
            (Some(resolved), Some(meta))
        }
        None => {
            if !args.stage7a_smoke && !args.verify_ready_only {
                return Err(
                    "replay requires --input-journal <PATH_TO_INPUT_JOURNAL_ZST> (zero legacy tape/fallback discovery)"
                        .to_string(),
                );
            }
            (None, None)
        }
    };

    if release_dir.is_some()
        && shared.expected_release_sha256.is_none()
        && !shared.allow_unpinned_release
    {
        return Err(
            "fail-closed sealed identity guard (P0-15): sealed `replay` requires --expected-release-sha256 or MEV_EXPECTED_RELEASE_SHA256 (pass --allow-unpinned-release only for non-production local diagnostics)"
                .to_string(),
        );
    }

    // Derive initial replay clock anchor strictly from InputJournal's first record `wall_ms`
    // (or header anchor `wall_ms` when no records exist; NEVER hardcode `1_798_000_000_000`!).
    let initial_hist_ms: u64 = input_journal_meta
        .as_ref()
        .map(|m| m.first_record_wall_ms.unwrap_or(m.start_wall_ms))
        .unwrap_or(0);
    let (clock, replay_virtual_clock, replay_rebased_clock) = match replay_timing {
        ReplayTimingMode::Wall1x => {
            let rc = Arc::new(RebasedWall1xClock::with_default_clamp(initial_hist_ms));
            (Arc::clone(&rc) as Arc<dyn RuntimeClock>, None, Some(rc))
        }
        ReplayTimingMode::Sequential | ReplayTimingMode::EventOverlap => {
            let vc = Arc::new(VirtualClock::new(initial_hist_ms));
            (Arc::clone(&vc) as Arc<dyn RuntimeClock>, Some(vc), None)
        }
    };

    let run_id = non_empty(env.get("SEARCHER_LIVE_SESSION_ID")).unwrap_or_else(|| {
        if let Some(ref meta) = input_journal_meta {
            if cli_mode == CliReplayMode::Deterministic {
                format!("replay-{}", meta.header.run_id)
            } else {
                format!("replay-wall1x-{}", meta.header.run_id)
            }
        } else {
            format!("replay-{}", mev_core::telemetry::new_run_uuid())
        }
    });

    let rpc_url = args
        .reth_rpc_url
        .clone()
        .or_else(|| non_empty(env.get("SEARCHER_LIVE_RPC_URL")))
        .or_else(|| Some("http://127.0.0.1:8545".to_string()));

    let anchor_block = args
        .from_block
        .or_else(|| {
            input_journal_meta
                .as_ref()
                .and_then(|m| m.first_block.as_ref().map(|b| b.block_number))
        })
        .unwrap_or(0);

    Ok(ResolvedRuntimeConfig {
        entry_mode: EntryMode::Replay,
        run_dir: shared.run_dir,
        run_id,
        chain_id: shared.chain_id,
        dry_run: true,
        broadcast_enabled: false,
        safety_config: shared.safety_config,
        clock,
        replay_virtual_clock,
        replay_rebased_clock,
        input_journal_meta,
        replay_timing,
        replay_execution_mode: ReplayExecutionMode::Production,
        runtime_source: if release_dir.is_some() {
            RuntimeCodeSourceMode::Release
        } else {
            RuntimeCodeSourceMode::Workspace
        },
        diagnostic_overrides: Vec::new(),
        ready_dir: None,
        release_dir,
        expected_release_sha256: shared.expected_release_sha256,
        allow_unpinned_release: shared.allow_unpinned_release,
        acceptance_root: None,
        venues_root: args.venues_root.clone(),
        input_journal_path,
        l0_cache_dir: args.l0_cache_dir.clone(),
        replay_discipline,
        max_blocks: args.max_blocks,
        seed_continuation_dir: None,
        mdbx_path: None,
        enabled_streams: ALL_ORDERFLOW_STREAMS.to_vec(),
        enabled_channels: vec![WaveChannelKind::DryRun],
        bounded_live_session_path: None,
        bounded_live_session: None,
        replay_from_block: args.from_block,
        replay_to_block: args.to_block,
        enforce_active: false,
        accept_selectors: Vec::new(),
        accept_orig_active: None,
        accept_recent_100b_logs_fixture: None,
        sql_live_input_path: non_empty(env.get("SEARCHER_SQL_LIVE_INPUT_PATH")).map(PathBuf::from),
        sql_live_input_sha256: non_empty(env.get("SEARCHER_SQL_LIVE_INPUT_SHA256")),
        touch_bindings_path: non_empty(env.get("SEARCHER_TOUCH_BINDINGS_PATH")).map(PathBuf::from),
        touch_bindings_sha256: non_empty(env.get("SEARCHER_TOUCH_BINDINGS_SHA256")),
        claim_bindings_path: non_empty(env.get("SEARCHER_CLAIM_BINDINGS_PATH")).map(PathBuf::from),
        claim_bindings_sha256: non_empty(env.get("SEARCHER_CLAIM_BINDINGS_SHA256")),
        claim_touch_bindings_path: non_empty(env.get("SEARCHER_CLAIM_TOUCH_BINDINGS_PATH"))
            .map(PathBuf::from),
        claim_touch_bindings_sha256: non_empty(env.get("SEARCHER_CLAIM_TOUCH_BINDINGS_SHA256")),
        beacon_sse_url: String::new(),
        reth_ws_url: String::new(),
        rpc_url,
        fresh_prices: false,
        anchor_block,
        max_hops: shared.max_hops,
        source_profiles: shared.source_profiles,
        bribe_bps: shared.bribe_bps,
        bribe_gas_basis: shared.bribe_gas_basis,
        profit_mode: shared.profit_mode,
        state_stream_eval_timeout_ms: shared.eval_timeout_ms,
        state_stream_slot_cutoff_grace_ms: shared.slot_cutoff_grace_ms,
        state_stream_max_probe_edges: shared.max_probe_edges,
        state_stream_max_replacements_per_block: shared.max_replacements_per_block,
        state_stream_max_maker_slots: shared.state_stream_max_maker_slots,
        ofa_target_block_span: shared.ofa_target_block_span,
        state_stream_min_bid_step_bps: shared.min_bid_step_bps,
        state_stream_min_bid_step_wei: shared.min_bid_step_wei,
        backrun_gas_used: shared.backrun_gas_used,
        runtime_commit: non_empty(env.get("SEARCHER_RUNTIME_COMMIT")),
        verify_ready_only: args.verify_ready_only,
        json_output: args.json,
        hold_for_signal_ms: args.hold_for_signal_ms,
        stage7a_smoke: args.stage7a_smoke,
        family_selector_overrides: parse_family_selector_overrides(env)?,
    })
}

/// Resolves & fail-closed validates `mev-searcher accept` arguments + `SEARCHER_*` env vars.
pub fn resolve_accept_config(
    args: &AcceptArgs,
    env: &dyn EnvSource,
) -> Result<ResolvedRuntimeConfig, String> {
    // Accept is strictly 0-broadcast dry-run (mirrors `protocol-acceptance-cli.ts`).
    if let Some(v) = non_empty(env.get("SEARCHER_DRY_RUN")) {
        if !parse_bool_strict("SEARCHER_DRY_RUN", &v)? {
            return Err("accept refuses SEARCHER_DRY_RUN=0 (acceptance is strictly dry-run)".to_string());
        }
    }
    if let Some(v) = non_empty(env.get("SEARCHER_SUBMIT")) {
        if parse_bool_strict("SEARCHER_SUBMIT", &v)? {
            return Err("accept refuses SEARCHER_SUBMIT=1 (acceptance never broadcasts)".to_string());
        }
    }

    let mut accept_selectors = Vec::new();
    for raw in &args.selector {
        for part in raw.split(',') {
            let s = part.trim().to_ascii_lowercase();
            if s.is_empty() {
                continue;
            }
            let valid = s.len() == 10
                && s.starts_with("0x")
                && s.as_bytes()[2..].iter().all(u8::is_ascii_hexdigit);
            if !valid {
                return Err(format!(
                    "invalid --selector '{part}' (expected 0x + 8 hex chars)"
                ));
            }
            accept_selectors.push(s);
        }
    }

    let accept_orig_active = match env.get("MEV_ACCEPTANCE_ORIG_ACTIVE") {
        Some(raw) => {
            let mut set = BTreeSet::new();
            for part in raw.split(',') {
                let s = part.trim().to_ascii_lowercase();
                if s.is_empty() {
                    continue;
                }
                let valid = s.len() == 10
                    && s.starts_with("0x")
                    && s.as_bytes()[2..].iter().all(u8::is_ascii_hexdigit);
                if !valid {
                    return Err(format!(
                        "invalid selector '{part}' in MEV_ACCEPTANCE_ORIG_ACTIVE (expected 0x + 8 hex chars)"
                    ));
                }
                set.insert(s);
            }
            Some(set)
        }
        None => None,
    };

    // P0-14: `--enforce-active` MUST run formal protocol acceptance (Rules 1-4) and NEVER exit
    // cleanly via bootstrap or `--verify-ready-only` without evaluating Rules 1-4!
    if args.enforce_active {
        if args.common.verify_ready_only {
            return Err(
                "--enforce-active cannot be combined with --verify-ready-only: formal protocol acceptance (Rules 1-4) is required"
                    .to_string(),
            );
        }
        if args.seed_continuation_dir.is_none() {
            return Err(
                "--enforce-active requires --seed-continuation-dir so formal protocol acceptance (Rules 1-4) runs"
                    .to_string(),
            );
        }
    }

    let shared = resolve_shared_fields(
        EntryMode::Accept,
        &args.common,
        None,
        true,
        false,
        SafetyOverrideInputs::default(),
        env,
    )?;

    let ready_dir = args
        .common
        .ready_dir
        .clone()
        .or_else(|| non_empty(env.get("SEARCHER_READY_ROOT")).map(PathBuf::from));
    let release_dir = args.common.release_dir.clone();
    let acceptance_root = args.common.acceptance_root.clone().or_else(|| {
        non_empty(env.get("SEARCHER_PROTOCOL_ACCEPTANCE_ROOT")).map(PathBuf::from)
    });

    // P0-15: `accept --enforce-active` ALWAYS requires an external `--expected-release-sha256` /
    // `MEV_EXPECTED_RELEASE_SHA256` lock and FORBIDS `--allow-unpinned-release`!
    if args.enforce_active {
        if shared.allow_unpinned_release {
            return Err(
                "fail-closed sealed identity guard (P0-15): `accept --enforce-active` forbids --allow-unpinned-release; pass --expected-release-sha256 or MEV_EXPECTED_RELEASE_SHA256"
                    .to_string(),
            );
        }
        if shared.expected_release_sha256.is_none() {
            return Err(
                "fail-closed sealed identity guard (P0-15): `accept --enforce-active` requires external --expected-release-sha256 or MEV_EXPECTED_RELEASE_SHA256"
                    .to_string(),
            );
        }
    }
    let has_sealed_accept_pkg =
        ready_dir.is_some() || release_dir.is_some() || acceptance_root.is_some();
    if has_sealed_accept_pkg
        && shared.expected_release_sha256.is_none()
        && !shared.allow_unpinned_release
    {
        return Err(
            "fail-closed sealed identity guard (P0-15): sealed `accept` requires --expected-release-sha256 or MEV_EXPECTED_RELEASE_SHA256 (pass --allow-unpinned-release only for non-enforced local diagnostics)"
                .to_string(),
        );
    }

    // P0-17: Remove hardcoded default `anchor_block = 26_708_786` override!
    // When omitted, `anchor_block == 0` signals that `(anchor_block, anchor_block_hash)` MUST be
    // derived strictly from the single verified continuation / sealed identity. When provided,
    // `--anchor-block` / `--head` acts strictly as an equality assertion against that identity.
    if let (Some(a), Some(h)) = (args.anchor_block, args.head) {
        if a != h {
            return Err(format!(
                "contradictory accept anchor flags: --anchor-block ({a}) != --head ({h})"
            ));
        }
    }
    let anchor_block = match args.anchor_block.or(args.head) {
        Some(0) => return Err("accept requires --anchor-block / --head > 0".to_string()),
        Some(b) => b,
        None => 0,
    };

    let run_id = non_empty(env.get("SEARCHER_LIVE_SESSION_ID"))
        .unwrap_or_else(|| format!("accept-{}", mev_core::telemetry::new_run_uuid()));

    Ok(ResolvedRuntimeConfig {
        entry_mode: EntryMode::Accept,
        run_dir: shared.run_dir,
        run_id,
        chain_id: shared.chain_id,
        dry_run: true,
        broadcast_enabled: false,
        safety_config: shared.safety_config,
        // Mandatory Accept clock: `VirtualClock`
        clock: Arc::new(VirtualClock::new(0)),
        replay_virtual_clock: None,
        replay_rebased_clock: None,
        input_journal_meta: None,
        replay_timing: ReplayTimingMode::Sequential,
        replay_execution_mode: ReplayExecutionMode::Production,
        runtime_source: RuntimeCodeSourceMode::Workspace,
        diagnostic_overrides: Vec::new(),
        ready_dir,
        release_dir,
        expected_release_sha256: shared.expected_release_sha256,
        allow_unpinned_release: shared.allow_unpinned_release,
        acceptance_root,
        venues_root: args.common.venues_root.clone(),
        input_journal_path: None,
        l0_cache_dir: None,
        replay_discipline: ReplayDiscipline::DeterministicParity,
        max_blocks: None,
        seed_continuation_dir: args.seed_continuation_dir.clone(),
        mdbx_path: None,
        enabled_streams: ALL_ORDERFLOW_STREAMS.to_vec(),
        enabled_channels: vec![WaveChannelKind::DryRun],
        bounded_live_session_path: None,
        bounded_live_session: None,
        replay_from_block: None,
        replay_to_block: None,
        enforce_active: args.enforce_active,
        accept_selectors,
        accept_orig_active,
        accept_recent_100b_logs_fixture: args.recent_100b_logs_fixture.clone(),
        sql_live_input_path: non_empty(env.get("SEARCHER_SQL_LIVE_INPUT_PATH")).map(PathBuf::from),
        sql_live_input_sha256: non_empty(env.get("SEARCHER_SQL_LIVE_INPUT_SHA256")),
        touch_bindings_path: non_empty(env.get("SEARCHER_TOUCH_BINDINGS_PATH")).map(PathBuf::from),
        touch_bindings_sha256: non_empty(env.get("SEARCHER_TOUCH_BINDINGS_SHA256")),
        claim_bindings_path: non_empty(env.get("SEARCHER_CLAIM_BINDINGS_PATH")).map(PathBuf::from),
        claim_bindings_sha256: non_empty(env.get("SEARCHER_CLAIM_BINDINGS_SHA256")),
        claim_touch_bindings_path: non_empty(env.get("SEARCHER_CLAIM_TOUCH_BINDINGS_PATH"))
            .map(PathBuf::from),
        claim_touch_bindings_sha256: non_empty(env.get("SEARCHER_CLAIM_TOUCH_BINDINGS_SHA256")),
        beacon_sse_url: String::new(),
        reth_ws_url: String::new(),
        rpc_url: args
            .common
            .rpc_url
            .clone()
            .or_else(|| non_empty(env.get("SEARCHER_LIVE_RPC_URL"))),
        fresh_prices: false,
        anchor_block,
        max_hops: shared.max_hops,
        source_profiles: shared.source_profiles,
        bribe_bps: shared.bribe_bps,
        bribe_gas_basis: shared.bribe_gas_basis,
        profit_mode: shared.profit_mode,
        state_stream_eval_timeout_ms: shared.eval_timeout_ms,
        state_stream_slot_cutoff_grace_ms: shared.slot_cutoff_grace_ms,
        state_stream_max_probe_edges: shared.max_probe_edges,
        state_stream_max_replacements_per_block: shared.max_replacements_per_block,
        state_stream_max_maker_slots: shared.state_stream_max_maker_slots,
        ofa_target_block_span: shared.ofa_target_block_span,
        state_stream_min_bid_step_bps: shared.min_bid_step_bps,
        state_stream_min_bid_step_wei: shared.min_bid_step_wei,
        backrun_gas_used: shared.backrun_gas_used,
        runtime_commit: non_empty(env.get("SEARCHER_RUNTIME_COMMIT")),
        verify_ready_only: args.common.verify_ready_only,
        json_output: args.common.json,
        hold_for_signal_ms: args.common.hold_for_signal_ms,
        stage7a_smoke: false,
        family_selector_overrides: parse_family_selector_overrides(env)?,
    })
}

#[cfg(test)]
mod c61_defaults_tests {
    use super::*;
    use crate::cli::{Cli, Command};
    use clap::Parser;

    #[test]
    fn c61_live_defaults_match_729c7db1_and_reject_zero_max_probe_edges() {
        let cli = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            "/tmp/c61-live-defaults-test",
            "--release-dir",
            "/tmp/c61-release",
            "--expected-release-sha256",
            "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291",
            "--dry-run",
        ])
        .expect("parse live args");
        let Command::Live(args) = cli.command else {
            panic!("expected live command");
        };

        let empty_env = MapEnv::default();
        let resolved = resolve_live_config(&args, &empty_env).expect("resolve live defaults");
        assert_eq!(resolved.state_stream_max_probe_edges, 400);
        assert_eq!(
            resolved.safety_config.min_net_profit_wei,
            U256::from(1_000_000_000_000u128)
        );
        assert_eq!(resolved.state_stream_min_bid_step_bps, 500);
        assert_eq!(
            resolved.state_stream_min_bid_step_wei,
            U256::from(5_000_000_000_000u128)
        );

        let zero_env = MapEnv::default().with("SEARCHER_STATE_STREAM_MAX_PROBE_EDGES", "0");
        let err = match resolve_live_config(&args, &zero_env) {
            Ok(_) => panic!("SEARCHER_STATE_STREAM_MAX_PROBE_EDGES=0 must fail closed"),
            Err(e) => e,
        };
        assert!(
            err.contains("SEARCHER_STATE_STREAM_MAX_PROBE_EDGES") && err.contains("> 0"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn c13_env_config_parses_per_source_execution_profiles() {
        let cli = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            "/tmp/c13-profiles-test",
            "--release-dir",
            "/tmp/c13-release",
            "--expected-release-sha256",
            "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291",
            "--dry-run",
        ])
        .expect("parse live args");
        let Command::Live(live_args) = cli.command else {
            panic!("expected live command");
        };

        // 1. Canonical defaults: StateStream=3 hops; all other 6 sources=6 hops.
        let resolved_default =
            resolve_live_config(&live_args, &MapEnv::default()).expect("resolve defaults");
        let ss = resolved_default
            .source_profiles
            .profile_for(OpportunitySource::StateStream);
        assert_eq!(ss.max_hops, 3);
        assert_eq!(ss.eval_budget_ms, 280);
        assert_eq!(ss.r2_budget_ms, 80);
        assert_eq!(ss.enum_budget_ms, 60);
        assert_eq!(ss.r3a_budget_ms, 120);
        assert_eq!(ss.queue_deadline_ms, 0);

        for src in [
            OpportunitySource::MevShare,
            OpportunitySource::Servo,
            OpportunitySource::MevBlocker,
        ] {
            let p = resolved_default.source_profiles.profile_for(src);
            assert_eq!(p.max_hops, 6);
            assert_eq!(p.eval_budget_ms, 400);
            assert_eq!(p.r2_budget_ms, 120);
            assert_eq!(p.enum_budget_ms, 150);
            assert_eq!(p.r3a_budget_ms, 150);
            assert_eq!(p.queue_deadline_ms, 400);
        }
        for src in [OpportunitySource::PublicMempool, OpportunitySource::Claim] {
            let p = resolved_default.source_profiles.profile_for(src);
            assert_eq!(p.max_hops, 6);
            assert_eq!(p.eval_budget_ms, 600);
            assert_eq!(p.r2_budget_ms, 150);
            assert_eq!(p.enum_budget_ms, 200);
            assert_eq!(p.r3a_budget_ms, 250);
            assert_eq!(p.queue_deadline_ms, 500);
        }
        let bs = resolved_default
            .source_profiles
            .profile_for(OpportunitySource::BlockScan);
        assert_eq!(bs.max_hops, 6);
        assert_eq!(bs.eval_budget_ms, 3000);
        assert_eq!(bs.r2_budget_ms, 0);
        assert_eq!(bs.enum_budget_ms, 1500);
        assert_eq!(bs.r3a_budget_ms, 1500);
        assert_eq!(bs.queue_deadline_ms, 0);

        // 2. Per-source env overrides + backward-compatible legacy eval timeout.
        let custom_env = MapEnv::default()
            .with("SEARCHER_STATE_STREAM_MAX_HOPS", "4")
            .with("SEARCHER_STATE_STREAM_R2_BUDGET_MS", "95")
            .with("SEARCHER_STATE_STREAM_EVAL_TIMEOUT_MS", "350")
            .with("SEARCHER_BLOCK_SCAN_EVAL_BUDGET_MS", "4500")
            .with("SEARCHER_PUBLIC_MEMPOOL_QUEUE_DEADLINE_MS", "750");
        let resolved_custom =
            resolve_live_config(&live_args, &custom_env).expect("resolve custom env");
        let ss_c = resolved_custom
            .source_profiles
            .profile_for(OpportunitySource::StateStream);
        assert_eq!(ss_c.max_hops, 4);
        assert_eq!(ss_c.r2_budget_ms, 95);
        assert_eq!(ss_c.eval_budget_ms, 350);
        assert_eq!(resolved_custom.state_stream_eval_timeout_ms, 350);
        assert_eq!(
            resolved_custom
                .source_profiles
                .profile_for(OpportunitySource::BlockScan)
                .eval_budget_ms,
            4500
        );
        assert_eq!(
            resolved_custom
                .source_profiles
                .profile_for(OpportunitySource::PublicMempool)
                .queue_deadline_ms,
            750
        );

        // 3. Explicit CLI `--max-hops` sets uniform max_hops across all sources unless per-source env overrides.
        let cli_hops = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            "/tmp/c13-profiles-hops",
            "--release-dir",
            "/tmp/c13-release",
            "--expected-release-sha256",
            "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291",
            "--dry-run",
            "--max-hops",
            "5",
        ])
        .expect("parse live --max-hops 5");
        let Command::Live(live_hops_args) = cli_hops.command else {
            panic!("expected live");
        };
        let resolved_hops =
            resolve_live_config(&live_hops_args, &MapEnv::default()).expect("resolve --max-hops");
        assert_eq!(
            resolved_hops
                .source_profiles
                .profile_for(OpportunitySource::StateStream)
                .max_hops,
            5
        );
        assert_eq!(
            resolved_hops
                .source_profiles
                .profile_for(OpportunitySource::BlockScan)
                .max_hops,
            5
        );

        // 4. Invalid per-source profile env fails closed.
        let bad_env = MapEnv::default().with("SEARCHER_STATE_STREAM_MAX_HOPS", "7");
        let bad_err = resolve_live_config(&live_args, &bad_env)
            .err()
            .expect("invalid max_hops must fail closed");
        assert!(bad_err.contains("SEARCHER_STATE_STREAM_MAX_HOPS"), "{bad_err}");

        // 5. Cut 1 replay strictly rejects unknown/legacy flags (`--tape-dir`, `--package-b-state-fixture`,
        //    `--mdbx-path`, `--replay-frames-dir`) via clap AND requires `--input-journal` unless
        //    `--verify-ready-only` or `--stage7a-smoke` is set.
        for forbidden_flag in [
            "--tape-dir",
            "--package-b-state-fixture",
            "--mdbx-path",
            "--replay-frames-dir",
            "--seed-continuation-dir",
            "--orderflow-journal-dir",
            "--corpus-dir",
            "--strict-cutoff",
        ] {
            assert!(
                Cli::try_parse_from([
                    "mev-searcher",
                    "replay",
                    "--out-dir",
                    "/tmp/c13-replay-reject",
                    forbidden_flag,
                    "/tmp/x",
                ])
                .is_err(),
                "legacy/unwired replay flag {forbidden_flag} MUST be rejected fail-fast by clap"
            );
        }

        let replay_missing_journal = Cli::try_parse_from([
            "mev-searcher",
            "replay",
            "--out-dir",
            "/tmp/c13-replay-missing",
        ])
        .expect("parse replay args");
        let Command::Replay(replay_args) = replay_missing_journal.command else {
            panic!("expected replay command");
        };
        let err = resolve_replay_config(&replay_args, &MapEnv::default())
            .err()
            .expect("replay without --input-journal must fail closed");
        assert!(err.contains("--input-journal"), "unexpected err: {err}");

        // `--verify-ready-only` does not require `--input-journal`, and ignores RETH_MDBX_PATH.
        let replay_vro = Cli::try_parse_from([
            "mev-searcher",
            "replay",
            "--out-dir",
            "/tmp/c13-replay-vro",
            "--verify-ready-only",
        ])
        .expect("parse replay --verify-ready-only");
        let Command::Replay(replay_vro_args) = replay_vro.command else {
            panic!("expected replay command");
        };
        let mdbx_env = MapEnv::default().with("RETH_MDBX_PATH", "/var/lib/reth/db");
        let r_vro = resolve_replay_config(&replay_vro_args, &mdbx_env)
            .expect("replay --verify-ready-only resolves");
        assert!(r_vro.mdbx_path.is_none());
    }

    #[test]
    fn c14_1_env_max_maker_slots_one_falls_back_cleanly() {
        let cli = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            "/tmp/c14-1-maker-slots-test",
            "--release-dir",
            "/tmp/c14-1-release",
            "--expected-release-sha256",
            "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291",
            "--dry-run",
        ])
        .expect("parse live args");
        let Command::Live(live_args) = cli.command else {
            panic!("expected live command");
        };

        // 1. Default is 2 (dual-UUID disjoint maker slots enabled).
        let default_cfg =
            resolve_live_config(&live_args, &MapEnv::default()).expect("resolve default");
        assert_eq!(default_cfg.state_stream_max_maker_slots, 2);
        assert_eq!(
            default_cfg.audit_summary_json()["stateStreamMaxMakerSlots"],
            2
        );

        // 2. Explicit SEARCHER_STATE_STREAM_MAX_MAKER_SLOTS=1 falls back to single-slot mode.
        let one_env = MapEnv::default().with("SEARCHER_STATE_STREAM_MAX_MAKER_SLOTS", "1");
        let one_cfg = resolve_live_config(&live_args, &one_env).expect("resolve =1");
        assert_eq!(one_cfg.state_stream_max_maker_slots, 1);
        assert_eq!(one_cfg.audit_summary_json()["stateStreamMaxMakerSlots"], 1);

        // 3. Explicit SEARCHER_STATE_STREAM_MAX_MAKER_SLOTS=2 succeeds.
        let two_env = MapEnv::default().with("SEARCHER_STATE_STREAM_MAX_MAKER_SLOTS", "2");
        let two_cfg = resolve_live_config(&live_args, &two_env).expect("resolve =2");
        assert_eq!(two_cfg.state_stream_max_maker_slots, 2);

        // 4. Out-of-range or non-numeric values fail closed!
        for bad in ["0", "3", "abc"] {
            let bad_env = MapEnv::default().with("SEARCHER_STATE_STREAM_MAX_MAKER_SLOTS", bad);
            let err = resolve_live_config(&live_args, &bad_env)
                .err()
                .unwrap_or_else(|| panic!("expected error for '{bad}'"));
            assert!(
                err.contains("SEARCHER_STATE_STREAM_MAX_MAKER_SLOTS"),
                "unexpected error for '{bad}': {err}"
            );
        }
    }

    #[test]
    fn c14_2_env_ofa_target_block_span_defaults_to_two_and_clamps_one_to_three() {
        let cli = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            "/tmp/c14-2-ofa-span-test",
            "--release-dir",
            "/tmp/c14-2-release",
            "--expected-release-sha256",
            "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291",
            "--dry-run",
        ])
        .expect("parse live args");
        let Command::Live(live_args) = cli.command else {
            panic!("expected live command");
        };

        // Default when unset is 2 (`B` and `B+1`).
        let default_cfg =
            resolve_live_config(&live_args, &MapEnv::default()).expect("resolve default");
        assert_eq!(default_cfg.ofa_target_block_span, 2);
        assert_eq!(default_cfg.audit_summary_json()["ofaTargetBlockSpan"], 2);

        // Explicit 1 reproduces single-block behavior; 2 and 3 preserved; out-of-range clamped 1..=3.
        for (raw, expected) in [("0", 1u64), ("1", 1), ("2", 2), ("3", 3), ("7", 3)] {
            let env = MapEnv::default().with("SEARCHER_OFA_TARGET_BLOCK_SPAN", raw);
            let cfg = resolve_live_config(&live_args, &env).expect("resolve span");
            assert_eq!(
                cfg.ofa_target_block_span, expected,
                "SEARCHER_OFA_TARGET_BLOCK_SPAN={raw}"
            );
        }

        // Non-numeric values fail closed.
        let bad_env = MapEnv::default().with("SEARCHER_OFA_TARGET_BLOCK_SPAN", "two");
        let err = resolve_live_config(&live_args, &bad_env)
            .err()
            .expect("non-numeric span must fail closed");
        assert!(err.contains("SEARCHER_OFA_TARGET_BLOCK_SPAN"), "{err}");
    }
}
