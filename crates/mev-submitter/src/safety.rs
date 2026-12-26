//! Stage 6.5.1 fail-closed live funding & session safety guards (`mev-submitter`).
//!
//! 100% pure-Rust equivalents of:
//! - `validateLiveEnvelope`
//! - `assertPendingBoundedLiveSession`
//! - `assertCoinbaseTipperDeployed`
//! - `standingPositionSafety`

#![forbid(unsafe_code)]

use alloy_primitives::{Address, B256, U256};
use mev_contracts::LiveSafetyConfig;

/// Structured fail-closed live safety error.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LiveSafetyViolation {
    InvalidEnvelope(String),
    MissingBoundedLiveSession(String),
    CoinbaseTipperNotDeployed {
        address: Address,
        code_len: usize,
    },
    OwnerBalanceBelowFloor {
        owner: Address,
        balance_wei: U256,
        min_required_wei: U256,
    },
    StandingPositionUnsafe {
        token: Address,
        residual_wei: U256,
        reason: String,
    },
}

impl std::fmt::Display for LiveSafetyViolation {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidEnvelope(msg) => write!(f, "validate_live_envelope failed: {msg}"),
            Self::MissingBoundedLiveSession(msg) => {
                write!(f, "assert_pending_bounded_live_session failed: {msg}")
            }
            Self::CoinbaseTipperNotDeployed { address, code_len } => write!(
                f,
                "assert_coinbase_tipper_deployed failed: address={address:#x} code_len={code_len}"
            ),
            Self::OwnerBalanceBelowFloor {
                owner,
                balance_wei,
                min_required_wei,
            } => write!(
                f,
                "owner ETH balance below floor: owner={owner:#x} balance={balance_wei} min={min_required_wei}"
            ),
            Self::StandingPositionUnsafe {
                token,
                residual_wei,
                reason,
            } => write!(
                f,
                "standing_position_safety failed: token={token:#x} residual={residual_wei} reason={reason}"
            ),
        }
    }
}

impl std::error::Error for LiveSafetyViolation {}

/// Validates the live safety envelope, owner balance floor, and tx spend ceiling.
pub fn validate_live_envelope(
    cfg: &LiveSafetyConfig,
    owner_eth_balance_wei: U256,
    proposed_tx_value_wei: U256,
    proposed_max_fee_per_gas_wei: U256,
) -> Result<(), LiveSafetyViolation> {
    cfg.validate()
        .map_err(|e| LiveSafetyViolation::InvalidEnvelope(e.to_string()))?;
    if owner_eth_balance_wei < cfg.min_owner_eth_balance_wei {
        return Err(LiveSafetyViolation::OwnerBalanceBelowFloor {
            owner: cfg.owner_address,
            balance_wei: owner_eth_balance_wei,
            min_required_wei: cfg.min_owner_eth_balance_wei,
        });
    }
    if proposed_tx_value_wei > cfg.max_single_tx_eth_wei {
        return Err(LiveSafetyViolation::InvalidEnvelope(format!(
            "tx value {proposed_tx_value_wei} exceeds max_single_tx_eth_wei {}",
            cfg.max_single_tx_eth_wei
        )));
    }
    if proposed_max_fee_per_gas_wei > cfg.max_gas_price_wei {
        return Err(LiveSafetyViolation::InvalidEnvelope(format!(
            "max_fee_per_gas {proposed_max_fee_per_gas_wei} exceeds max_gas_price_wei {}",
            cfg.max_gas_price_wei
        )));
    }
    Ok(())
}

/// Session authorization metadata checked before live broadcasting.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BoundedLiveSessionMarker {
    pub session_id: String,
    pub max_blocks: u64,
    pub max_spend_wei: U256,
    pub expires_at_ms: u64,
    pub armed: bool,
}

/// Fail-closed check matching `assertPendingBoundedLiveSession` (Stage 6.5.1).
pub fn assert_pending_bounded_live_session(
    cfg: &LiveSafetyConfig,
    marker: Option<&BoundedLiveSessionMarker>,
    now_ms: u64,
) -> Result<(), LiveSafetyViolation> {
    if !cfg.broadcast_enabled || !cfg.require_pending_bounded_live_session {
        return Ok(());
    }
    let Some(m) = marker else {
        return Err(LiveSafetyViolation::MissingBoundedLiveSession(
            "broadcast_enabled=true requires an explicit bounded live session marker".into(),
        ));
    };
    if !m.armed {
        return Err(LiveSafetyViolation::MissingBoundedLiveSession(format!(
            "session {} is not armed",
            m.session_id
        )));
    }
    if m.session_id.trim().is_empty() || m.max_blocks == 0 || m.max_spend_wei.is_zero() {
        return Err(LiveSafetyViolation::MissingBoundedLiveSession(
            "session marker has zero bounds or empty id".into(),
        ));
    }
    if now_ms >= m.expires_at_ms {
        return Err(LiveSafetyViolation::MissingBoundedLiveSession(format!(
            "session {} expired at {} (now={now_ms})",
            m.session_id, m.expires_at_ms
        )));
    }
    Ok(())
}

/// Fail-closed check matching `assertCoinbaseTipperDeployed` (Stage 6.5.1).
pub fn assert_coinbase_tipper_deployed(
    cfg: &LiveSafetyConfig,
    deployed_bytecode: &[u8],
    expected_code_hash: Option<B256>,
) -> Result<(), LiveSafetyViolation> {
    if !cfg.require_coinbase_tipper_deployed {
        return Ok(());
    }
    if cfg.coinbase_tipper_address == Address::ZERO || deployed_bytecode.is_empty() {
        return Err(LiveSafetyViolation::CoinbaseTipperNotDeployed {
            address: cfg.coinbase_tipper_address,
            code_len: deployed_bytecode.len(),
        });
    }
    if let Some(expected) = expected_code_hash {
        let actual = alloy_primitives::keccak256(deployed_bytecode);
        if actual != expected {
            return Err(LiveSafetyViolation::InvalidEnvelope(format!(
                "coinbase tipper codehash mismatch: expected={expected:#x} actual={actual:#x}"
            )));
        }
    }
    Ok(())
}

/// Fail-closed check matching `standingPositionSafety` (Stage 6.5.1):
/// forbids leaving an unauthorized residual token balance on executor after a cycle.
pub fn standing_position_safety(
    cfg: &LiveSafetyConfig,
    token: Address,
    leaves_standing_position: bool,
    residual_wei: U256,
) -> Result<(), LiveSafetyViolation> {
    if !cfg.enforce_standing_position_safety {
        return Ok(());
    }
    if leaves_standing_position || !residual_wei.is_zero() {
        return Err(LiveSafetyViolation::StandingPositionUnsafe {
            token,
            residual_wei,
            reason: "executor route leaves unhedged standing position".into(),
        });
    }
    Ok(())
}
