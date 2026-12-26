//! Entrypoint modes (`Live | Replay | Accept`) and fail-closed `LiveSafetyConfig`.
//!
//! Hard invariant: ZERO silent defaults — every critical economic, safety, and envelope switch
//! is a required non-`Option` field.

#![forbid(unsafe_code)]

use alloy_primitives::{Address, U256};
use serde::{Deserialize, Serialize};

/// The 3 synchronized pure-Rust entrypoints compiled into `mev-searcher`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EntryMode {
    Live,
    Replay,
    Accept,
}

/// Replay execution timing mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReplayTimingMode {
    /// Deterministic sequential replay (Layer 1 0-wei parity & 215-wave dominance).
    Sequential,
    /// Physical millisecond-spaced wall-1x replay with real preemption (Layer 2 bid dominance).
    Wall1x,
    /// Event-overlap stress replay.
    EventOverlap,
}

/// Fail-closed live safety & funding envelope configuration (Stage 6.5.1).
///
/// Every critical economic and safety gate is REQUIRED non-`Option` (zero silent defaults).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveSafetyConfig {
    pub chain_id: u64,
    pub dry_run: bool,
    pub broadcast_enabled: bool,
    pub max_single_tx_eth_wei: U256,
    pub min_owner_eth_balance_wei: U256,
    pub max_gas_price_wei: U256,
    pub min_net_profit_wei: U256,
    pub require_pending_bounded_live_session: bool,
    pub require_coinbase_tipper_deployed: bool,
    pub enforce_standing_position_safety: bool,
    pub require_trusted_metadata_for_wave: bool,
    pub executor_address: Address,
    pub owner_address: Address,
    pub coinbase_tipper_address: Address,
    pub authorized_run_dir: String,
    pub protected_addresses: Vec<Address>,
}

/// Structured fail-closed safety violation returned by `LiveSafetyConfig::validate`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SafetyConfigError {
    InvalidChainId(u64),
    ContradictoryDryRunAndBroadcast,
    ZeroAddress(&'static str),
    ZeroThreshold(&'static str),
    EmptyAuthorizedRunDir,
}

impl std::fmt::Display for SafetyConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidChainId(id) => write!(f, "invalid chain_id={id} (must be > 0)"),
            Self::ContradictoryDryRunAndBroadcast => {
                write!(f, "contradictory config: dry_run=true and broadcast_enabled=true")
            }
            Self::ZeroAddress(field) => write!(f, "zero address forbidden for {field}"),
            Self::ZeroThreshold(field) => write!(f, "zero safety threshold forbidden for {field}"),
            Self::EmptyAuthorizedRunDir => write!(f, "authorized_run_dir must be non-empty"),
        }
    }
}

impl std::error::Error for SafetyConfigError {}

impl LiveSafetyConfig {
    /// Strict fail-closed validation of the live envelope before startup or submission.
    pub fn validate(&self) -> Result<(), SafetyConfigError> {
        if self.chain_id == 0 {
            return Err(SafetyConfigError::InvalidChainId(self.chain_id));
        }
        if self.dry_run && self.broadcast_enabled {
            return Err(SafetyConfigError::ContradictoryDryRunAndBroadcast);
        }
        if self.executor_address == Address::ZERO {
            return Err(SafetyConfigError::ZeroAddress("executor_address"));
        }
        if self.owner_address == Address::ZERO {
            return Err(SafetyConfigError::ZeroAddress("owner_address"));
        }
        if self.require_coinbase_tipper_deployed && self.coinbase_tipper_address == Address::ZERO {
            return Err(SafetyConfigError::ZeroAddress("coinbase_tipper_address"));
        }
        if self.max_gas_price_wei.is_zero() {
            return Err(SafetyConfigError::ZeroThreshold("max_gas_price_wei"));
        }
        if self.max_single_tx_eth_wei.is_zero() {
            return Err(SafetyConfigError::ZeroThreshold("max_single_tx_eth_wei"));
        }
        if self.authorized_run_dir.trim().is_empty() {
            return Err(SafetyConfigError::EmptyAuthorizedRunDir);
        }
        Ok(())
    }
}
