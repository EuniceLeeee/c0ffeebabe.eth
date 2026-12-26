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
use std::path::{Path, PathBuf};
use std::sync::Arc;

use alloy_primitives::{Address, U256};
use mev_contracts::{
    EntryMode, LiveSafetyConfig, RebasedWall1xClock, ReplayTimingMode, RuntimeClock, SystemClock,
    VirtualClock,
};

use crate::cli::{AcceptArgs, CommonBootstrapArgs, LiveArgs, ReplayArgs};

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
    Adapter,
    Diagnostic,
    Benchmark,
}

impl ReplayExecutionMode {
    pub fn parse_strict(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "production" => Ok(Self::Production),
            "adapter" => Ok(Self::Adapter),
            "diagnostic" => Ok(Self::Diagnostic),
            "benchmark" => Ok(Self::Benchmark),
            other => Err(format!(
                "Invalid --replay-mode '{other}' (expected production | adapter | diagnostic | benchmark)"
            )),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuntimeCodeSourceMode {
    Workspace,
    Release,
}

impl RuntimeCodeSourceMode {
    pub fn parse_strict(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "workspace" => Ok(Self::Workspace),
            "release" => Ok(Self::Release),
            other => Err(format!(
                "Invalid --runtime-source '{other}' (expected workspace | release)"
            )),
        }
    }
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
    pub corpus_dir: Option<PathBuf>,
    pub seed_continuation_dir: Option<PathBuf>,
    pub package_b_state_fixture: Option<PathBuf>,
    pub recent_100b_logs_fixture: Option<PathBuf>,
    pub enforce_active: bool,
    pub accept_selectors: Vec<String>,
    /// Explicit prior-active selector set from `MEV_ACCEPTANCE_ORIG_ACTIVE` (matching TS `!== undefined`).
    pub accept_orig_active: Option<BTreeSet<String>>,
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
    pub bribe_bps: u32,
    pub bribe_gas_basis: BribeGasBasis,
    pub profit_mode: ProfitModeKind,
    pub state_stream_eval_timeout_ms: u64,
    pub state_stream_slot_cutoff_grace_ms: u64,
    pub state_stream_max_probe_edges: u32,
    pub state_stream_max_replacements_per_block: u32,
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
        serde_json::json!({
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
            "hasCorpusDir": self.corpus_dir.is_some(),
            "hasTouchBindings": self.touch_bindings_path.is_some() || self.touch_bindings_sha256.is_some(),
            "hasClaimBindings": self.claim_bindings_path.is_some() || self.claim_bindings_sha256.is_some(),
            "hasClaimTouchBindings": self.claim_touch_bindings_path.is_some() || self.claim_touch_bindings_sha256.is_some(),
            "hasRpcUrl": self.rpc_url.is_some(),
            "freshPrices": self.fresh_prices,
            "maxHops": self.max_hops,
            "bribeBps": self.bribe_bps,
            "bribeGasBasis": format!("{:?}", self.bribe_gas_basis),
            "profitMode": self.profit_mode.as_str(),
            "stateStreamMaxProbeEdges": self.state_stream_max_probe_edges,
            "stateStreamMaxReplacementsPerBlock": self.state_stream_max_replacements_per_block,
            "stateStreamMinBidStepBps": self.state_stream_min_bid_step_bps,
            "stateStreamMinBidStepWei": self.state_stream_min_bid_step_wei.to_string(),
            "backrunGasUsed": self.backrun_gas_used,
        })
    }
}

struct SharedResolvedFields {
    run_dir: PathBuf,
    chain_id: u64,
    expected_release_sha256: Option<String>,
    allow_unpinned_release: bool,
    safety_config: LiveSafetyConfig,
    max_hops: u32,
    bribe_bps: u32,
    bribe_gas_basis: BribeGasBasis,
    profit_mode: ProfitModeKind,
    eval_timeout_ms: u64,
    slot_cutoff_grace_ms: u64,
    max_probe_edges: u32,
    max_replacements_per_block: u32,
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

fn parse_replay_timing_strict(raw: &str) -> Result<ReplayTimingMode, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "sequential" => Ok(ReplayTimingMode::Sequential),
        "wall-1x" => Ok(ReplayTimingMode::Wall1x),
        "event-overlap" => Ok(ReplayTimingMode::EventOverlap),
        other => Err(format!(
            "Invalid --state-stream-timing '{other}' (expected sequential | wall-1x | event-overlap)"
        )),
    }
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

fn resolve_shared_fields(
    entry_mode: EntryMode,
    common: &CommonBootstrapArgs,
    explicit_run_dir_fallback: Option<PathBuf>,
    dry_run: bool,
    broadcast_enabled: bool,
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

    let eval_timeout_ms = match non_empty(env.get("SEARCHER_STATE_STREAM_EVAL_TIMEOUT_MS")) {
        Some(v) => parse_u64_strict("SEARCHER_STATE_STREAM_EVAL_TIMEOUT_MS", &v)?,
        None => 280,
    };
    if eval_timeout_ms == 0 {
        return Err("SEARCHER_STATE_STREAM_EVAL_TIMEOUT_MS must be > 0".to_string());
    }

    let slot_cutoff_grace_ms = match non_empty(env.get("SEARCHER_STATE_STREAM_SLOT_CUTOFF_GRACE_MS")) {
        Some(v) => parse_u64_strict("SEARCHER_STATE_STREAM_SLOT_CUTOFF_GRACE_MS", &v)?,
        None => 3_500,
    };

    let max_probe_edges = match non_empty(env.get("SEARCHER_STATE_STREAM_MAX_PROBE_EDGES")) {
        Some(v) => parse_u32_strict("SEARCHER_STATE_STREAM_MAX_PROBE_EDGES", &v)?,
        None => 0,
    };

    let max_replacements_per_block =
        match non_empty(env.get("SEARCHER_STATE_STREAM_MAX_REPLACEMENTS_PER_BLOCK")) {
            Some(v) => parse_u32_strict("SEARCHER_STATE_STREAM_MAX_REPLACEMENTS_PER_BLOCK", &v)?,
            None => 16,
        };

    let min_bid_step_bps = match non_empty(env.get("SEARCHER_STATE_STREAM_MIN_BID_STEP_BPS")) {
        Some(v) => parse_u32_strict("SEARCHER_STATE_STREAM_MIN_BID_STEP_BPS", &v)?,
        None => 50,
    };
    if min_bid_step_bps > 10_000 {
        return Err(format!(
            "SEARCHER_STATE_STREAM_MIN_BID_STEP_BPS={min_bid_step_bps} exceeds 10000"
        ));
    }

    let min_bid_step_wei = match non_empty(env.get("SEARCHER_STATE_STREAM_MIN_BID_STEP_WEI")) {
        Some(v) => parse_u256_strict("SEARCHER_STATE_STREAM_MIN_BID_STEP_WEI", &v)?,
        None => U256::from(100_000_000_000_000u128),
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

    let tipper_address = parse_address_strict("coinbase_tipper_address", CANONICAL_DRY_RUN_TIPPER)?;

    let max_single_tx_eth_wei = match non_empty(env.get("MEV_LIVE_MAX_WALLET_ETH")) {
        Some(v) => parse_eth_to_wei_strict("MEV_LIVE_MAX_WALLET_ETH", &v)?,
        None => U256::from(1_000_000_000_000_000_000u128),
    };
    let min_net_profit_wei = match non_empty(env.get("SEARCHER_BACKRUN_MIN_NET_WEI")) {
        Some(v) => parse_u256_strict("SEARCHER_BACKRUN_MIN_NET_WEI", &v)?,
        None => U256::from(1_000_000_000_000_000u128),
    };

    let safety_config = LiveSafetyConfig {
        chain_id,
        dry_run,
        broadcast_enabled,
        max_single_tx_eth_wei,
        min_owner_eth_balance_wei: U256::from(100_000_000_000_000_000u128),
        max_gas_price_wei: U256::from(100_000_000_000u128),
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
        bribe_bps,
        bribe_gas_basis,
        profit_mode,
        eval_timeout_ms,
        slot_cutoff_grace_ms,
        max_probe_edges,
        max_replacements_per_block,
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

    let broadcast_enabled =
        args.broadcast || (!dry_run && (env_submit == Some(true) || env_blockscan_submit == Some(true)));
    if !dry_run || broadcast_enabled {
        return Err(
            "Wave R1 fail-closed guard refuses live mainnet broadcast; run with --dry-run / SEARCHER_DRY_RUN=1 until Wave R5 cutover"
                .to_string(),
        );
    }

    if let Some(ref src) = args.blockscan_pricing_source {
        match src.trim().to_ascii_lowercase().as_str() {
            "fresh-prices" | "shared-live-journal" | "live-continuation" => {}
            other => {
                return Err(format!(
                    "Invalid --blockscan-pricing-source '{other}' (expected fresh-prices | shared-live-journal | live-continuation)"
                ));
            }
        }
    }

    let shared = resolve_shared_fields(EntryMode::Live, &args.common, None, dry_run, false, env)?;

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

    // P0-15: Sealed `live` mode strictly requires an external `--expected-release-sha256` /
    // `MEV_EXPECTED_RELEASE_SHA256` identity lock by default and forbids `--allow-unpinned-release`!
    if shared.allow_unpinned_release {
        return Err(
            "fail-closed sealed identity guard (P0-15): `live` mode forbids --allow-unpinned-release; pass --expected-release-sha256 or MEV_EXPECTED_RELEASE_SHA256"
                .to_string(),
        );
    }
    let has_sealed_live_pkg =
        ready_dir.is_some() || release_dir.is_some() || acceptance_root.is_some();
    if has_sealed_live_pkg && shared.expected_release_sha256.is_none() {
        return Err(
            "fail-closed sealed identity guard (P0-15): sealed `live` mode requires external --expected-release-sha256 or MEV_EXPECTED_RELEASE_SHA256"
                .to_string(),
        );
    }

    let beacon_sse_url = args
        .beacon_sse_url
        .clone()
        .or_else(|| non_empty(env.get("SEARCHER_BEACON_SSE_URL")))
        .unwrap_or_else(|| "http://127.0.0.1:5052/eth/v1/events?topics=head".to_string());
    let reth_ws_url = args
        .reth_ws_url
        .clone()
        .or_else(|| non_empty(env.get("SEARCHER_LIVE_WS_URL")))
        .or_else(|| non_empty(env.get("MAINNET_WS_URL")))
        .unwrap_or_else(|| "ws://127.0.0.1:8546".to_string());
    let rpc_url = args
        .common
        .rpc_url
        .clone()
        .or_else(|| non_empty(env.get("SEARCHER_LIVE_RPC_URL")))
        .or_else(|| non_empty(env.get("MAINNET_RPC_URL")));

    let run_id = non_empty(env.get("SEARCHER_LIVE_SESSION_ID"))
        .unwrap_or_else(|| format!("live-{}", mev_core::telemetry::new_run_uuid()));

    Ok(ResolvedRuntimeConfig {
        entry_mode: EntryMode::Live,
        run_dir: shared.run_dir,
        run_id,
        chain_id: shared.chain_id,
        dry_run: true,
        broadcast_enabled: false,
        safety_config: shared.safety_config,
        // Mandatory Live clock: `SystemClock`
        clock: Arc::new(SystemClock),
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
        corpus_dir: None,
        seed_continuation_dir: None,
        package_b_state_fixture: None,
        recent_100b_logs_fixture: None,
        enforce_active: false,
        accept_selectors: Vec::new(),
        accept_orig_active: None,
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
        fresh_prices: args.fresh_prices,
        anchor_block: 0,
        max_hops: shared.max_hops,
        bribe_bps: shared.bribe_bps,
        bribe_gas_basis: shared.bribe_gas_basis,
        profit_mode: shared.profit_mode,
        state_stream_eval_timeout_ms: shared.eval_timeout_ms,
        state_stream_slot_cutoff_grace_ms: shared.slot_cutoff_grace_ms,
        state_stream_max_probe_edges: shared.max_probe_edges,
        state_stream_max_replacements_per_block: shared.max_replacements_per_block,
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

    let replay_timing = match (&args.mode, args.state_stream_timing.as_deref()) {
        (Some(cli_mode), Some(raw_timing)) => {
            let m1: ReplayTimingMode = (*cli_mode).into();
            let m2 = parse_replay_timing_strict(raw_timing)?;
            if m1 != m2 {
                return Err(format!(
                    "contradictory replay timing flags: --mode={m1:?} vs --state-stream-timing={m2:?}"
                ));
            }
            m1
        }
        (Some(cli_mode), None) => (*cli_mode).into(),
        (None, Some(raw_timing)) => parse_replay_timing_strict(raw_timing)?,
        (None, None) => ReplayTimingMode::Sequential,
    };

    let replay_execution_mode = match args.replay_mode.as_deref() {
        Some(raw) => ReplayExecutionMode::parse_strict(raw)?,
        None => ReplayExecutionMode::Diagnostic,
    };

    let runtime_source = match args.runtime_source.as_deref() {
        Some(raw) => RuntimeCodeSourceMode::parse_strict(raw)?,
        None => RuntimeCodeSourceMode::Workspace,
    };
    let release_dir = args
        .common
        .release_dir
        .clone()
        .or_else(|| non_empty(env.get("SEARCHER_DELEGATED_RELEASE_DIR")).map(PathBuf::from));
    if runtime_source == RuntimeCodeSourceMode::Release && release_dir.is_none() {
        return Err("--runtime-source=release requires --release-dir <DIR>".to_string());
    }

    // Collect & validate diagnostic overrides (matches `runtime-environment.ts::collectAndValidateReplayOverrides`)
    let mut diagnostic_overrides = Vec::new();
    if let Some(ref pm) = args.common.profit_mode {
        if ProfitModeKind::parse_strict(pm)? != ProfitModeKind::PositiveEv {
            diagnostic_overrides.push(format!("profitMode={pm}"));
        }
    }
    if let Some(budget_ms) = args.backrun_eval_budget_ms {
        diagnostic_overrides.push(format!("backrunEvalBudgetMs={budget_ms}"));
    }
    if args.backrun_ignore_block_prefix {
        diagnostic_overrides.push("backrunIgnoreBlockPrefix=true".to_string());
    }
    if let Some(h) = args.common.max_hops {
        diagnostic_overrides.push(format!("maxHops={h}"));
    }
    if let Some(ref d) = args.disable_selectors {
        if !d.trim().is_empty() {
            diagnostic_overrides.push(format!("disabledSelectors={}", d.trim()));
        }
    }
    if let Some(ref r) = args.refresh_selectors {
        if !r.trim().is_empty() {
            diagnostic_overrides.push(format!("refreshSelectors={}", r.trim()));
        }
    }
    if let Some(ref code_ov) = args.common.botvm_code_override {
        match code_ov.trim() {
            "0" => {}
            "1" => diagnostic_overrides.push("botvmCodeOverride=1".to_string()),
            other => {
                return Err(format!(
                    "Invalid --botvm-code-override '{other}' (expected 0 or 1)"
                ));
            }
        }
    }
    if args.common.allow_unpinned_release {
        diagnostic_overrides.push("allowUnpinnedRelease=true".to_string());
    }
    if replay_execution_mode == ReplayExecutionMode::Production && !diagnostic_overrides.is_empty() {
        return Err(format!(
            "--replay-mode=production forbids diagnostic overrides ({}); use --replay-mode=diagnostic",
            diagnostic_overrides.join(", ")
        ));
    }

    if let (Some(from_b), Some(to_b)) = (args.from_block, args.to_block) {
        if to_b < from_b {
            return Err(format!(
                "invalid block range: --to-block ({to_b}) < --from-block ({from_b})"
            ));
        }
    }

    let shared = resolve_shared_fields(
        EntryMode::Replay,
        &args.common,
        args.out_dir.clone(),
        true,
        false,
        env,
    )?;

    let ready_dir = args
        .common
        .ready_dir
        .clone()
        .or_else(|| non_empty(env.get("SEARCHER_READY_ROOT")).map(PathBuf::from));
    let acceptance_root = args.common.acceptance_root.clone().or_else(|| {
        non_empty(env.get("SEARCHER_PROTOCOL_ACCEPTANCE_ROOT")).map(PathBuf::from)
    });
    let has_sealed_replay_pkg = ready_dir.is_some()
        || release_dir.is_some()
        || acceptance_root.is_some()
        || runtime_source == RuntimeCodeSourceMode::Release;
    if has_sealed_replay_pkg
        && shared.expected_release_sha256.is_none()
        && !shared.allow_unpinned_release
    {
        return Err(
            "fail-closed sealed identity guard (P0-15): sealed `replay` requires --expected-release-sha256 or MEV_EXPECTED_RELEASE_SHA256 (pass --allow-unpinned-release only for non-production local diagnostics)"
                .to_string(),
        );
    }

    // Mandatory Replay clock selection:
    // - `Wall1x` => `RebasedWall1xClock`
    // - `Sequential` / `EventOverlap` => `VirtualClock`
    let initial_hist_ms: u64 = 1_798_000_000_000;
    let clock: Arc<dyn RuntimeClock> = match replay_timing {
        ReplayTimingMode::Wall1x => Arc::new(RebasedWall1xClock::with_default_clamp(initial_hist_ms)),
        ReplayTimingMode::Sequential | ReplayTimingMode::EventOverlap => {
            Arc::new(VirtualClock::new(initial_hist_ms))
        }
    };

    let run_id = args
        .expected_run_id
        .clone()
        .or_else(|| non_empty(env.get("SEARCHER_LIVE_SESSION_ID")))
        .unwrap_or_else(|| format!("replay-{}", mev_core::telemetry::new_run_uuid()));

    Ok(ResolvedRuntimeConfig {
        entry_mode: EntryMode::Replay,
        run_dir: shared.run_dir,
        run_id,
        chain_id: shared.chain_id,
        dry_run: true,
        broadcast_enabled: false,
        safety_config: shared.safety_config,
        clock,
        replay_timing,
        replay_execution_mode,
        runtime_source,
        diagnostic_overrides,
        ready_dir,
        release_dir,
        expected_release_sha256: shared.expected_release_sha256,
        allow_unpinned_release: shared.allow_unpinned_release,
        acceptance_root,
        venues_root: args.common.venues_root.clone(),
        corpus_dir: args.corpus_dir.clone(),
        seed_continuation_dir: None,
        package_b_state_fixture: None,
        recent_100b_logs_fixture: None,
        enforce_active: false,
        accept_selectors: Vec::new(),
        accept_orig_active: None,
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
        anchor_block: args.target_block.or(args.from_block).unwrap_or(0),
        max_hops: shared.max_hops,
        bribe_bps: shared.bribe_bps,
        bribe_gas_basis: shared.bribe_gas_basis,
        profit_mode: shared.profit_mode,
        state_stream_eval_timeout_ms: shared.eval_timeout_ms,
        state_stream_slot_cutoff_grace_ms: shared.slot_cutoff_grace_ms,
        state_stream_max_probe_edges: shared.max_probe_edges,
        state_stream_max_replacements_per_block: shared.max_replacements_per_block,
        state_stream_min_bid_step_bps: shared.min_bid_step_bps,
        state_stream_min_bid_step_wei: shared.min_bid_step_wei,
        backrun_gas_used: shared.backrun_gas_used,
        runtime_commit: non_empty(env.get("SEARCHER_RUNTIME_COMMIT")),
        verify_ready_only: args.common.verify_ready_only,
        json_output: args.common.json,
        hold_for_signal_ms: args.common.hold_for_signal_ms,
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

    let shared = resolve_shared_fields(EntryMode::Accept, &args.common, None, true, false, env)?;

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
        clock: Arc::new(VirtualClock::new(1_798_000_000_000)),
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
        corpus_dir: None,
        seed_continuation_dir: args.seed_continuation_dir.clone(),
        package_b_state_fixture: args.package_b_state_fixture.clone(),
        recent_100b_logs_fixture: args.recent_100b_logs_fixture.clone(),
        enforce_active: args.enforce_active,
        accept_selectors,
        accept_orig_active,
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
        bribe_bps: shared.bribe_bps,
        bribe_gas_basis: shared.bribe_gas_basis,
        profit_mode: shared.profit_mode,
        state_stream_eval_timeout_ms: shared.eval_timeout_ms,
        state_stream_slot_cutoff_grace_ms: shared.slot_cutoff_grace_ms,
        state_stream_max_probe_edges: shared.max_probe_edges,
        state_stream_max_replacements_per_block: shared.max_replacements_per_block,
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
