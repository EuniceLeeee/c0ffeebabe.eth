//! Stage 6.5 fail-closed live funding, session, tipper, standing-position, and circuit-breaker
//! safety guards (`mev-submitter`, `#![forbid(unsafe_code)]`).
//!
//! 100% pure-Rust equivalents of:
//! - `validateLiveEnvelope` (`listener/src/searcher/live-envelope.ts`)
//! - `assertPendingBoundedLiveSession` / `captureBoundedLiveSession` (`bounded-live-session.ts`)
//! - `assertCoinbaseTipperDeployed` (`submitter.ts` + `coinbase-bribe.ts`)
//! - `standingPositionSafety` (`standing-guard.ts` + `bundle-router.ts`)
//! - Stage 6.5 composite pre-broadcast guard integrating `SubmissionFollowup` circuit-breaker.

#![forbid(unsafe_code)]

use alloy_primitives::{keccak256, Address, B256, U256};
use mev_contracts::{LiveSafetyConfig, WaveCandidate};

use crate::followup::SubmissionFollowup;

/// Canonical 16-byte ownerless stateless `CoinbaseTipper` runtime bytecode
/// (`PUSH0 PUSH0 PUSH0 PUSH0 CALLVALUE COINBASE GAS CALL PUSH1 0x0e JUMPI PUSH0 PUSH0 REVERT JUMPDEST STOP`).
pub const COINBASE_TIPPER_RUNTIME_BYTES: [u8; 16] = [
    0x5f, 0x5f, 0x5f, 0x5f, 0x34, 0x41, 0x5a, 0xf1, 0x60, 0x0e, 0x57, 0x5f, 0x5f, 0xfd, 0x5b, 0x00,
];

/// Default authorized bounded-live wallet cap (`0.2 ETH`, matching `live-envelope.ts`).
pub const AUTHORIZED_MAX_WALLET_WEI: U256 = U256::from_limbs([200_000_000_000_000_000, 0, 0, 0]);

/// Keccak-256 hash of [`COINBASE_TIPPER_RUNTIME_BYTES`].
pub fn canonical_coinbase_tipper_codehash() -> B256 {
    keccak256(COINBASE_TIPPER_RUNTIME_BYTES)
}

/// Structured fail-closed live safety error.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LiveSafetyViolation {
    InvalidEnvelope(String),
    MissingBoundedLiveSession(String),
    TargetBlockOutsideSessionWindow {
        target_block: u64,
        first_target_block: u64,
        last_target_block: u64,
    },
    SessionSpendBudgetExceeded {
        cumulative_plus_worst_wei: U256,
        max_spend_wei: U256,
    },
    CoinbaseTipperNotDeployed {
        address: Address,
        code_len: usize,
    },
    OwnerBalanceBelowFloor {
        owner: Address,
        balance_wei: U256,
        min_required_wei: U256,
    },
    WalletBalanceExceedsCap {
        owner: Address,
        balance_wei: U256,
        max_wallet_wei: U256,
    },
    SignerOwnerMismatch {
        signer: Address,
        expected_owner: Address,
    },
    UnauthorizedExecutor {
        executor: Address,
        expected_executor: Address,
    },
    NetProfitBelowFloor {
        net_profit_wei: U256,
        min_net_profit_wei: U256,
    },
    StandingPositionUnsafe {
        token: Address,
        residual_wei: U256,
        reason: String,
    },
    CircuitBreakerTripped {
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
            Self::TargetBlockOutsideSessionWindow {
                target_block,
                first_target_block,
                last_target_block,
            } => write!(
                f,
                "bounded-live:target-outside-window target_block={target_block} allowed=[{first_target_block}..={last_target_block}]"
            ),
            Self::SessionSpendBudgetExceeded {
                cumulative_plus_worst_wei,
                max_spend_wei,
            } => write!(
                f,
                "bounded-live:spend-limit cumulative_plus_worst={cumulative_plus_worst_wei} max_spend={max_spend_wei}"
            ),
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
            Self::WalletBalanceExceedsCap {
                owner,
                balance_wei,
                max_wallet_wei,
            } => write!(
                f,
                "bounded-live wallet balance exceeds cap: owner={owner:#x} balance={balance_wei} cap={max_wallet_wei}"
            ),
            Self::SignerOwnerMismatch {
                signer,
                expected_owner,
            } => write!(
                f,
                "bounded-live signer {signer:#x} does not match expected owner {expected_owner:#x}"
            ),
            Self::UnauthorizedExecutor {
                executor,
                expected_executor,
            } => write!(
                f,
                "candidate executor {executor:#x} does not match configured executor {expected_executor:#x}"
            ),
            Self::NetProfitBelowFloor {
                net_profit_wei,
                min_net_profit_wei,
            } => write!(
                f,
                "candidate net_profit_wei={net_profit_wei} below min_net_profit_wei={min_net_profit_wei}"
            ),
            Self::StandingPositionUnsafe {
                token,
                residual_wei,
                reason,
            } => write!(
                f,
                "standing_position_safety failed: token={token:#x} residual={residual_wei} reason={reason}"
            ),
            Self::CircuitBreakerTripped { reason } => {
                write!(f, "circuit_breaker_tripped: {reason}")
            }
        }
    }
}

impl std::error::Error for LiveSafetyViolation {}

/// Validates the live safety envelope, owner balance floor, and tx spend / gas price ceilings.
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

/// Extended Stage 6.5 live envelope validation enforcing upper wallet balance cap (`<= 0.2 ETH`)
/// and signer/owner ownership identity in addition to [`validate_live_envelope`].
pub fn validate_live_envelope_strict(
    cfg: &LiveSafetyConfig,
    signer_address: Address,
    onchain_executor_owner: Address,
    owner_eth_balance_wei: U256,
    max_wallet_wei: U256,
    proposed_tx_value_wei: U256,
    proposed_max_fee_per_gas_wei: U256,
) -> Result<(), LiveSafetyViolation> {
    validate_live_envelope(
        cfg,
        owner_eth_balance_wei,
        proposed_tx_value_wei,
        proposed_max_fee_per_gas_wei,
    )?;
    if signer_address != cfg.owner_address {
        return Err(LiveSafetyViolation::SignerOwnerMismatch {
            signer: signer_address,
            expected_owner: cfg.owner_address,
        });
    }
    if onchain_executor_owner != signer_address {
        return Err(LiveSafetyViolation::SignerOwnerMismatch {
            signer: signer_address,
            expected_owner: onchain_executor_owner,
        });
    }
    if max_wallet_wei.is_zero() || max_wallet_wei > AUTHORIZED_MAX_WALLET_WEI {
        return Err(LiveSafetyViolation::InvalidEnvelope(format!(
            "max_wallet_wei {max_wallet_wei} must be in (0, {AUTHORIZED_MAX_WALLET_WEI}]"
        )));
    }
    if owner_eth_balance_wei > max_wallet_wei {
        return Err(LiveSafetyViolation::WalletBalanceExceedsCap {
            owner: cfg.owner_address,
            balance_wei: owner_eth_balance_wei,
            max_wallet_wei,
        });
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

/// Optional target-block range & spend accounting attached to a [`BoundedLiveSessionMarker`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BoundedLiveSessionBounds {
    pub first_target_block: u64,
    pub last_target_block: u64,
    pub cumulative_spent_wei: U256,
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

/// Enforces block window and cumulative spend budget for an active bounded live session.
pub fn assert_bounded_live_session_window(
    cfg: &LiveSafetyConfig,
    marker: Option<&BoundedLiveSessionMarker>,
    bounds: Option<&BoundedLiveSessionBounds>,
    target_block: u64,
    proposed_worst_gas_cost_wei: U256,
    now_ms: u64,
) -> Result<(), LiveSafetyViolation> {
    assert_pending_bounded_live_session(cfg, marker, now_ms)?;
    if !cfg.broadcast_enabled || !cfg.require_pending_bounded_live_session {
        return Ok(());
    }
    if let (Some(m), Some(b)) = (marker, bounds) {
        if b.first_target_block == 0
            || b.last_target_block < b.first_target_block
            || (b.last_target_block - b.first_target_block).saturating_add(1) > m.max_blocks
        {
            return Err(LiveSafetyViolation::MissingBoundedLiveSession(
                "invalid bounded live session block window".into(),
            ));
        }
        if target_block < b.first_target_block || target_block > b.last_target_block {
            return Err(LiveSafetyViolation::TargetBlockOutsideSessionWindow {
                target_block,
                first_target_block: b.first_target_block,
                last_target_block: b.last_target_block,
            });
        }
        let total = b
            .cumulative_spent_wei
            .saturating_add(proposed_worst_gas_cost_wei);
        if total > m.max_spend_wei {
            return Err(LiveSafetyViolation::SessionSpendBudgetExceeded {
                cumulative_plus_worst_wei: total,
                max_spend_wei: m.max_spend_wei,
            });
        }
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
        let actual = keccak256(deployed_bytecode);
        if actual != expected {
            return Err(LiveSafetyViolation::InvalidEnvelope(format!(
                "coinbase tipper codehash mismatch: expected={expected:#x} actual={actual:#x}"
            )));
        }
    }
    Ok(())
}

/// Strict canonical check requiring exact 16-byte [`COINBASE_TIPPER_RUNTIME_BYTES`] deployment.
pub fn assert_canonical_coinbase_tipper_deployed(
    cfg: &LiveSafetyConfig,
    deployed_bytecode: &[u8],
) -> Result<(), LiveSafetyViolation> {
    assert_coinbase_tipper_deployed(
        cfg,
        deployed_bytecode,
        Some(canonical_coinbase_tipper_codehash()),
    )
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

/// Runtime safety snapshot supplied to `LiveMultiChannelWaveSink` / `DryRunWaveSink` so every
/// `submit_wave` call runs the full Stage 6.5 fail-closed gate stack.
#[derive(Debug, Clone)]
pub struct LiveSafetyRuntimeState {
    pub owner_eth_balance_wei: U256,
    pub max_wallet_wei: Option<U256>,
    pub signer_address: Option<Address>,
    pub onchain_executor_owner: Option<Address>,
    pub bounded_session: Option<BoundedLiveSessionMarker>,
    pub bounded_session_bounds: Option<BoundedLiveSessionBounds>,
    pub coinbase_tipper_bytecode: Vec<u8>,
    pub expected_tipper_codehash: Option<B256>,
    pub leaves_standing_position: bool,
    pub standing_position_residual_wei: U256,
    pub standing_position_authorized: bool,
}

impl LiveSafetyRuntimeState {
    /// Builds a minimal dry-run-safe baseline state derived from `cfg`.
    pub fn for_dry_run(cfg: &LiveSafetyConfig) -> Self {
        Self {
            owner_eth_balance_wei: cfg.min_owner_eth_balance_wei,
            max_wallet_wei: None,
            signer_address: None,
            onchain_executor_owner: None,
            bounded_session: None,
            bounded_session_bounds: None,
            coinbase_tipper_bytecode: COINBASE_TIPPER_RUNTIME_BYTES.to_vec(),
            expected_tipper_codehash: Some(canonical_coinbase_tipper_codehash()),
            leaves_standing_position: false,
            standing_position_residual_wei: U256::ZERO,
            standing_position_authorized: false,
        }
    }
}

/// Complete Stage 6.5 fail-closed pre-submission guard evaluated prior to every live broadcast.
pub fn validate_live_submission_guards(
    cfg: &LiveSafetyConfig,
    runtime: &LiveSafetyRuntimeState,
    candidate: &WaveCandidate,
    followup: Option<&SubmissionFollowup>,
    now_ms: u64,
) -> Result<(), LiveSafetyViolation> {
    // 1. Live envelope + owner balance floor + gas/value ceilings (catches dry_run && broadcast_enabled).
    validate_live_envelope(
        cfg,
        runtime.owner_eth_balance_wei,
        U256::ZERO,
        U256::from(candidate.max_fee_per_gas_wei),
    )?;

    // 2. Optional strict signer/owner/wallet-cap checks (mandatory when broadcast_enabled && configured).
    if cfg.broadcast_enabled {
        if let Some(signer) = runtime.signer_address {
            if signer != cfg.owner_address {
                return Err(LiveSafetyViolation::SignerOwnerMismatch {
                    signer,
                    expected_owner: cfg.owner_address,
                });
            }
            if let Some(onchain_owner) = runtime.onchain_executor_owner {
                if onchain_owner != signer {
                    return Err(LiveSafetyViolation::SignerOwnerMismatch {
                        signer,
                        expected_owner: onchain_owner,
                    });
                }
            }
        }
        if let Some(cap) = runtime.max_wallet_wei {
            if cap.is_zero() || cap > AUTHORIZED_MAX_WALLET_WEI {
                return Err(LiveSafetyViolation::InvalidEnvelope(format!(
                    "max_wallet_wei {cap} outside (0, {AUTHORIZED_MAX_WALLET_WEI}]"
                )));
            }
            if runtime.owner_eth_balance_wei > cap {
                return Err(LiveSafetyViolation::WalletBalanceExceedsCap {
                    owner: cfg.owner_address,
                    balance_wei: runtime.owner_eth_balance_wei,
                    max_wallet_wei: cap,
                });
            }
        }
    }

    // 3. Executor address & minimum net profit floor.
    if candidate.executor_address != cfg.executor_address {
        return Err(LiveSafetyViolation::UnauthorizedExecutor {
            executor: candidate.executor_address,
            expected_executor: cfg.executor_address,
        });
    }
    if candidate.net_profit_wei < cfg.min_net_profit_wei {
        return Err(LiveSafetyViolation::NetProfitBelowFloor {
            net_profit_wei: candidate.net_profit_wei,
            min_net_profit_wei: cfg.min_net_profit_wei,
        });
    }
    if candidate.max_priority_fee_per_gas_wei > candidate.max_fee_per_gas_wei {
        return Err(LiveSafetyViolation::InvalidEnvelope(format!(
            "max_priority_fee_per_gas {} exceeds max_fee_per_gas {}",
            candidate.max_priority_fee_per_gas_wei, candidate.max_fee_per_gas_wei
        )));
    }

    // 4. Bounded live session authorization + window + cumulative spend budget.
    let worst_gas_cost = U256::from(candidate.gas_limit)
        .saturating_mul(U256::from(candidate.max_fee_per_gas_wei));
    assert_bounded_live_session_window(
        cfg,
        runtime.bounded_session.as_ref(),
        runtime.bounded_session_bounds.as_ref(),
        candidate.target_block,
        worst_gas_cost,
        now_ms,
    )?;

    // 5. Coinbase tipper bytecode deployment check (when required and broadcasting live).
    if cfg.broadcast_enabled {
        assert_coinbase_tipper_deployed(
            cfg,
            &runtime.coinbase_tipper_bytecode,
            runtime.expected_tipper_codehash,
        )?;
    }

    // 6. Standing position safety check.
    if !runtime.standing_position_authorized {
        standing_position_safety(
            cfg,
            candidate.profit_token,
            runtime.leaves_standing_position,
            runtime.standing_position_residual_wei,
        )?;
    }

    // 7. Realized-PnL / consecutive-loss / balance-drop circuit-breaker kill-switch.
    if let Some(f) = followup {
        f.check_circuit_breaker()?;
    }

    Ok(())
}
