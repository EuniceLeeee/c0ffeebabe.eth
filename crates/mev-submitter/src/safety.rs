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

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, MutexGuard};

use alloy_primitives::{keccak256, Address, B256, U256};
use mev_contracts::{LiveSafetyConfig, WaveCandidate};

use crate::followup::SubmissionFollowup;

#[inline]
fn lock_budget<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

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
    DryRunStateForbiddenForBroadcast,
    MissingFollowupCircuitBreaker,
    MissingVerifiedLiveEvidence {
        field: &'static str,
        detail: String,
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
            Self::DryRunStateForbiddenForBroadcast => {
                write!(
                    f,
                    "dry-run LiveSafetyRuntimeState is strictly forbidden when broadcast_enabled=true"
                )
            }
            Self::MissingFollowupCircuitBreaker => {
                write!(
                    f,
                    "broadcast_enabled=true requires an attached Arc<SubmissionFollowup> circuit-breaker"
                )
            }
            Self::MissingVerifiedLiveEvidence { field, detail } => {
                write!(
                    f,
                    "missing verified live broadcast safety evidence for `{field}`: {detail}"
                )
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

/// Identifies a mutually-exclusive on-chain nonce execution slot (`C13.3`):
/// at most ONE transaction can execute on-chain for `(signer, target_block, nonce)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct NonceSpendSlotKey {
    pub signer: Address,
    pub target_block: u64,
    pub nonce: u64,
}

#[derive(Debug, Default, Clone)]
struct NonceSpendSlotState {
    committed_peak_wei: U256,
    active_reservations: BTreeMap<u64, U256>,
    finalized_confirmed: bool,
}

impl NonceSpendSlotState {
    fn peak_active_wei(&self) -> U256 {
        self.active_reservations
            .values()
            .copied()
            .max()
            .unwrap_or(U256::ZERO)
    }

    fn total_wei(&self) -> U256 {
        self.committed_peak_wei.max(self.peak_active_wei())
    }

    fn reserved_wei(&self) -> U256 {
        self.total_wei().saturating_sub(self.committed_peak_wei)
    }

    fn is_empty(&self) -> bool {
        self.committed_peak_wei.is_zero() && self.active_reservations.is_empty()
    }
}

/// Atomic session spend-budget reservation guard (`P0-12` + `C13.3` marginal-max per nonce slot).
///
/// Reserves `worst_gas_cost_wei` atomically BEFORE broadcast dispatch:
/// - For competing mutually-exclusive bundles sharing `(signer, target_block, nonce)`,
///   [`SessionSpendBudget::try_reserve_for_nonce_slot`] charges ONLY the marginal positive delta
///   above the slot's existing peak reserved/committed spend (`new_worst.saturating_sub(peak)`).
/// - On pre-send abort or definite channel rejection (`remote_order_unknown == false`), call
///   [`SpendReservationGuard::refund_definite_rejection`] to restore the budget.
/// - On `Submitted` or `RemoteOrderUnknown`, call [`SpendReservationGuard::commit`] or
///   [`SpendReservationGuard::commit_returning_delta`] — budget is NEVER refunded on
///   `RemoteOrderUnknown`!
/// - Dropping an unresolved guard commits fail-closed so budget can never leak back on early return.
#[derive(Debug, Clone)]
pub struct SessionSpendBudget {
    inner: Arc<Mutex<SessionSpendBudgetInner>>,
}

#[derive(Debug, Clone)]
struct SessionSpendBudgetInner {
    remaining_wei: U256,
    reserved_wei: U256,
    committed_wei: U256,
    next_reservation_id: u64,
    nonce_slots: BTreeMap<NonceSpendSlotKey, NonceSpendSlotState>,
}

impl SessionSpendBudget {
    pub fn new(initial_remaining_wei: U256) -> Self {
        Self {
            inner: Arc::new(Mutex::new(SessionSpendBudgetInner {
                remaining_wei: initial_remaining_wei,
                reserved_wei: U256::ZERO,
                committed_wei: U256::ZERO,
                next_reservation_id: 1,
                nonce_slots: BTreeMap::new(),
            })),
        }
    }

    pub fn remaining_wei(&self) -> U256 {
        lock_budget(&self.inner).remaining_wei
    }

    pub fn reserved_wei(&self) -> U256 {
        lock_budget(&self.inner).reserved_wei
    }

    pub fn committed_wei(&self) -> U256 {
        lock_budget(&self.inner).committed_wei
    }

    /// Returns the peak committed spend tracked for a mutually-exclusive nonce slot (`C13.3`).
    pub fn slot_committed_peak_wei(&self, slot_key: NonceSpendSlotKey) -> U256 {
        lock_budget(&self.inner)
            .nonce_slots
            .get(&slot_key)
            .map(|s| s.committed_peak_wei)
            .unwrap_or(U256::ZERO)
    }

    /// Returns the total (committed + reserved) marginal peak spend tracked for a
    /// mutually-exclusive `(signer, target_block, nonce)` slot (`C14.1 ②b`).
    pub fn slot_total_wei(&self, slot_key: NonceSpendSlotKey) -> U256 {
        lock_budget(&self.inner)
            .nonce_slots
            .get(&slot_key)
            .map(NonceSpendSlotState::total_wei)
            .unwrap_or(U256::ZERO)
    }

    /// Atomically reserves `amount_wei` prior to live broadcast, failing closed if insufficient.
    pub fn try_reserve(
        &self,
        amount_wei: U256,
    ) -> Result<SpendReservationGuard, LiveSafetyViolation> {
        let mut g = lock_budget(&self.inner);
        if amount_wei > g.remaining_wei {
            let max_spend = g
                .remaining_wei
                .saturating_add(g.reserved_wei)
                .saturating_add(g.committed_wei);
            let would_be = g
                .committed_wei
                .saturating_add(g.reserved_wei)
                .saturating_add(amount_wei);
            return Err(LiveSafetyViolation::SessionSpendBudgetExceeded {
                cumulative_plus_worst_wei: would_be,
                max_spend_wei: max_spend,
            });
        }
        g.remaining_wei = g.remaining_wei.saturating_sub(amount_wei);
        g.reserved_wei = g.reserved_wei.saturating_add(amount_wei);
        Ok(SpendReservationGuard {
            budget: self.clone(),
            amount_wei,
            slot: None,
            resolved: false,
        })
    }

    /// Atomically reserves marginal-max `amount_wei` for a mutually-exclusive `(signer, target_block,
    /// nonce)` execution slot (`C13.3`).
    ///
    /// Physically at most ONE transaction can execute on-chain for `(signer, target_block, nonce)`,
    /// so competing bundles sharing the same slot only draw `amount_wei.saturating_sub(existing_peak)`
    /// from `remaining_wei`, while strictly enforcing the overall session spend cap!
    pub fn try_reserve_for_nonce_slot(
        &self,
        slot_key: NonceSpendSlotKey,
        amount_wei: U256,
    ) -> Result<SpendReservationGuard, LiveSafetyViolation> {
        let mut g = lock_budget(&self.inner);
        let old_total = g
            .nonce_slots
            .get(&slot_key)
            .map(NonceSpendSlotState::total_wei)
            .unwrap_or(U256::ZERO);
        let new_total = old_total.max(amount_wei);
        let marginal_delta = new_total.saturating_sub(old_total);
        if marginal_delta > g.remaining_wei {
            let max_spend = g
                .remaining_wei
                .saturating_add(g.reserved_wei)
                .saturating_add(g.committed_wei);
            let would_be = g
                .committed_wei
                .saturating_add(g.reserved_wei)
                .saturating_add(marginal_delta);
            return Err(LiveSafetyViolation::SessionSpendBudgetExceeded {
                cumulative_plus_worst_wei: would_be,
                max_spend_wei: max_spend,
            });
        }
        let res_id = g.next_reservation_id;
        g.next_reservation_id = g.next_reservation_id.saturating_add(1);
        g.remaining_wei = g.remaining_wei.saturating_sub(marginal_delta);
        g.reserved_wei = g.reserved_wei.saturating_add(marginal_delta);
        let slot = g.nonce_slots.entry(slot_key).or_default();
        slot.active_reservations.insert(res_id, amount_wei);
        Ok(SpendReservationGuard {
            budget: self.clone(),
            amount_wei,
            slot: Some((slot_key, res_id)),
            resolved: false,
        })
    }

    fn commit_amount(&self, amount_wei: U256) -> U256 {
        let mut g = lock_budget(&self.inner);
        g.reserved_wei = g.reserved_wei.saturating_sub(amount_wei);
        g.committed_wei = g.committed_wei.saturating_add(amount_wei);
        amount_wei
    }

    fn commit_slot_reservation(&self, slot_key: NonceSpendSlotKey, res_id: u64) -> U256 {
        let mut g = lock_budget(&self.inner);
        let (delta_committed, should_remove) = {
            let Some(slot) = g.nonce_slots.get_mut(&slot_key) else {
                return U256::ZERO;
            };
            let Some(amount_wei) = slot.active_reservations.remove(&res_id) else {
                return U256::ZERO;
            };
            let old_committed = slot.committed_peak_wei;
            slot.committed_peak_wei = slot.committed_peak_wei.max(amount_wei);
            let delta = slot.committed_peak_wei.saturating_sub(old_committed);
            let remove =
                slot.is_empty() || (slot.finalized_confirmed && slot.active_reservations.is_empty());
            (delta, remove)
        };
        g.reserved_wei = g.reserved_wei.saturating_sub(delta_committed);
        g.committed_wei = g.committed_wei.saturating_add(delta_committed);
        if should_remove {
            g.nonce_slots.remove(&slot_key);
        }
        delta_committed
    }

    fn refund_amount(&self, amount_wei: U256) {
        let mut g = lock_budget(&self.inner);
        g.reserved_wei = g.reserved_wei.saturating_sub(amount_wei);
        g.remaining_wei = g.remaining_wei.saturating_add(amount_wei);
    }

    fn refund_slot_reservation(&self, slot_key: NonceSpendSlotKey, res_id: u64) {
        let mut g = lock_budget(&self.inner);
        let (refund_delta, should_remove) = {
            let Some(slot) = g.nonce_slots.get_mut(&slot_key) else {
                return;
            };
            let old_reserved = slot.reserved_wei();
            if slot.active_reservations.remove(&res_id).is_none() {
                return;
            }
            let new_reserved = slot.reserved_wei();
            let delta = old_reserved.saturating_sub(new_reserved);
            let remove =
                slot.is_empty() || (slot.finalized_confirmed && slot.active_reservations.is_empty());
            (delta, remove)
        };
        g.reserved_wei = g.reserved_wei.saturating_sub(refund_delta);
        g.remaining_wei = g.remaining_wei.saturating_add(refund_delta);
        if should_remove {
            g.nonce_slots.remove(&slot_key);
        }
    }

    /// Reconciles tracked `(signer, target_block, nonce)` slots against a newly observed canonical
    /// head block and authoritative on-chain pending nonce (`C13.3`):
    /// - Confirmed slots (`nonce < onchain_pending_nonce`): stay permanently committed and are
    ///   pruned once no in-flight reservations remain.
    /// - Missed-block slots (`target_block <= head_block && nonce >= onchain_pending_nonce`):
    ///   refund their peak committed spend back into `remaining_wei` (conserving any still
    ///   in-flight reservations until they settle) and return the exact wei refunded.
    pub fn reconcile_nonce_slots(
        &self,
        signer: Address,
        head_block: u64,
        onchain_pending_nonce: u64,
    ) -> U256 {
        let mut g = lock_budget(&self.inner);
        let keys: Vec<NonceSpendSlotKey> = g
            .nonce_slots
            .keys()
            .copied()
            .filter(|k| k.signer == signer)
            .collect();
        let mut total_refunded = U256::ZERO;
        for key in keys {
            if key.nonce < onchain_pending_nonce {
                let should_remove = if let Some(slot) = g.nonce_slots.get_mut(&key) {
                    slot.finalized_confirmed = true;
                    slot.active_reservations.is_empty()
                } else {
                    false
                };
                if should_remove {
                    g.nonce_slots.remove(&key);
                }
            } else if key.target_block <= head_block {
                let (old_committed, old_reserved, new_reserved, refund_now, should_remove) = {
                    let Some(slot) = g.nonce_slots.get_mut(&key) else {
                        continue;
                    };
                    let old_committed = slot.committed_peak_wei;
                    let old_total = slot.total_wei();
                    let old_reserved = slot.reserved_wei();
                    slot.committed_peak_wei = U256::ZERO;
                    let new_total = slot.total_wei();
                    let new_reserved = slot.reserved_wei();
                    let refund_now = old_total.saturating_sub(new_total);
                    (
                        old_committed,
                        old_reserved,
                        new_reserved,
                        refund_now,
                        slot.is_empty(),
                    )
                };
                let committed_drop = old_committed.min(g.committed_wei);
                g.committed_wei = g.committed_wei.saturating_sub(committed_drop);
                g.reserved_wei = g
                    .reserved_wei
                    .saturating_sub(old_reserved)
                    .saturating_add(new_reserved);
                let actual_refund = refund_now.min(committed_drop);
                g.remaining_wei = g.remaining_wei.saturating_add(actual_refund);
                total_refunded = total_refunded.saturating_add(actual_refund);
                if should_remove {
                    g.nonce_slots.remove(&key);
                }
            }
        }
        total_refunded
    }

    /// Refunds committed spend for dropped/missed-block orders that were never included on-chain.
    ///
    /// Saturating-subtracts up to `committed_wei`, restores that exact refunded amount back into
    /// `remaining_wei`, and returns the actual refunded wei.
    pub fn refund_committed_spend(&self, amount_wei: U256) -> U256 {
        let mut g = lock_budget(&self.inner);
        let refunded = amount_wei.min(g.committed_wei);
        if !refunded.is_zero() {
            g.committed_wei = g.committed_wei.saturating_sub(refunded);
            g.remaining_wei = g.remaining_wei.saturating_add(refunded);
        }
        refunded
    }
}

/// RAII token for an atomically reserved session spend slice (`P0-12` + `C13.3`).
#[derive(Debug)]
pub struct SpendReservationGuard {
    budget: SessionSpendBudget,
    amount_wei: U256,
    slot: Option<(NonceSpendSlotKey, u64)>,
    resolved: bool,
}

impl SpendReservationGuard {
    pub fn amount_wei(&self) -> U256 {
        self.amount_wei
    }

    /// Permanently commits the reserved spend (used on `Submitted` AND `RemoteOrderUnknown`).
    pub fn commit(self) {
        let _ = self.commit_returning_delta();
    }

    /// Permanently commits the reserved spend and returns the exact marginal wei newly added to
    /// `committed_wei` (equals `amount_wei` for non-slot reservations, or the marginal peak delta
    /// for shared `(signer, target_block, nonce)` slots).
    pub fn commit_returning_delta(mut self) -> U256 {
        if !self.resolved {
            self.resolved = true;
            match self.slot {
                Some((slot_key, res_id)) => self.budget.commit_slot_reservation(slot_key, res_id),
                None => self.budget.commit_amount(self.amount_wei),
            }
        } else {
            U256::ZERO
        }
    }

    /// Refunds the reserved spend ONLY on pre-send abort or definite rejection (`remote_order_unknown == false`).
    pub fn refund_definite_rejection(mut self) {
        if !self.resolved {
            self.resolved = true;
            match self.slot {
                Some((slot_key, res_id)) => self.budget.refund_slot_reservation(slot_key, res_id),
                None => self.budget.refund_amount(self.amount_wei),
            }
        }
    }
}

impl Drop for SpendReservationGuard {
    fn drop(&mut self) {
        if !self.resolved {
            self.resolved = true;
            match self.slot {
                Some((slot_key, res_id)) => {
                    let _ = self.budget.commit_slot_reservation(slot_key, res_id);
                }
                None => {
                    let _ = self.budget.commit_amount(self.amount_wei);
                }
            }
        }
    }
}

/// Verified on-chain inputs required to construct a fail-closed live broadcast safety state (`P0-12`).
#[derive(Debug, Clone)]
pub struct LiveBroadcastSafetyInput {
    pub owner_eth_balance_wei: U256,
    pub signer_address: Address,
    pub executor_onchain_owner: Address,
    pub wallet_cap_wei: U256,
    pub session_remaining_spend_wei: U256,
    pub bounded_session: BoundedLiveSessionMarker,
    pub bounded_session_bounds: BoundedLiveSessionBounds,
    pub tipper_deployed_bytecode: Vec<u8>,
    pub expected_tipper_codehash: Option<B256>,
    pub standing_position_clean: bool,
    pub standing_position_residual_wei: U256,
    pub standing_position_authorized: bool,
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
    /// `true` when constructed via [`LiveSafetyRuntimeState::for_dry_run`]; strictly rejected when
    /// `cfg.broadcast_enabled == true` (`P0-12`).
    pub dry_run_state_only: bool,
    /// Explicit remaining session spend budget (wei) required for live broadcast (`P0-12`).
    pub session_remaining_spend_wei: Option<U256>,
    /// Explicit proof that `coinbase_tipper_bytecode` was verified on-chain (`P0-12`).
    pub tipper_bytecode_verified_onchain: bool,
    /// Explicit proof that standing positions were verified clean on-chain (`P0-12`).
    pub standing_position_verified_clean: bool,
}

impl LiveSafetyRuntimeState {
    /// Builds a strictly dry-run-only baseline state derived from `cfg`.
    ///
    /// Hard invariant (`P0-12`): `dry_run_state_only == true` causes
    /// [`validate_live_submission_guards`] / [`validate_live_safety`] to ALWAYS reject if
    /// `cfg.broadcast_enabled == true`!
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
            dry_run_state_only: true,
            session_remaining_spend_wei: None,
            tipper_bytecode_verified_onchain: false,
            standing_position_verified_clean: false,
        }
    }

    /// Fail-closed live broadcast constructor (`P0-12`): NEVER falls back to `for_dry_run` defaults.
    ///
    /// Requires explicit real on-chain `owner_eth_balance_wei`, verified `executor_onchain_owner`
    /// matching `cfg.owner_address`, explicit `wallet_cap_wei <= 0.2 ETH`, explicit
    /// `session_remaining_spend_wei`, armed & bounded live session, verified live tipper bytecode,
    /// and verified clean standing positions!
    pub fn for_live_broadcast(
        cfg: &LiveSafetyConfig,
        input: LiveBroadcastSafetyInput,
        now_ms: u64,
    ) -> Result<Self, LiveSafetyViolation> {
        cfg.validate()
            .map_err(|e| LiveSafetyViolation::InvalidEnvelope(e.to_string()))?;
        if cfg.dry_run || !cfg.broadcast_enabled {
            return Err(LiveSafetyViolation::InvalidEnvelope(
                "for_live_broadcast requires dry_run=false and broadcast_enabled=true".into(),
            ));
        }
        validate_live_envelope_strict(
            cfg,
            input.signer_address,
            input.executor_onchain_owner,
            input.owner_eth_balance_wei,
            input.wallet_cap_wei,
            U256::ZERO,
            cfg.max_gas_price_wei,
        )?;
        assert_pending_bounded_live_session(cfg, Some(&input.bounded_session), now_ms)?;
        let bounds = &input.bounded_session_bounds;
        if bounds.first_target_block == 0
            || bounds.last_target_block < bounds.first_target_block
            || (bounds.last_target_block - bounds.first_target_block).saturating_add(1)
                > input.bounded_session.max_blocks
        {
            return Err(LiveSafetyViolation::MissingBoundedLiveSession(
                "invalid bounded live session block window".into(),
            ));
        }
        if input.session_remaining_spend_wei.is_zero()
            || input.session_remaining_spend_wei > input.bounded_session.max_spend_wei
        {
            return Err(LiveSafetyViolation::MissingVerifiedLiveEvidence {
                field: "session_remaining_spend_wei",
                detail: format!(
                    "must be in (0, max_spend_wei={}], got {}",
                    input.bounded_session.max_spend_wei, input.session_remaining_spend_wei
                ),
            });
        }
        let expected_codehash = input.expected_tipper_codehash.or_else(|| {
            cfg.require_coinbase_tipper_deployed
                .then(canonical_coinbase_tipper_codehash)
        });
        assert_coinbase_tipper_deployed(cfg, &input.tipper_deployed_bytecode, expected_codehash)?;
        if cfg.enforce_standing_position_safety && !input.standing_position_authorized {
            if !input.standing_position_clean {
                return Err(LiveSafetyViolation::MissingVerifiedLiveEvidence {
                    field: "standing_position_clean",
                    detail: "standing position clean verification failed or was not proven".into(),
                });
            }
            standing_position_safety(
                cfg,
                Address::ZERO,
                !input.standing_position_clean,
                input.standing_position_residual_wei,
            )?;
        }

        Ok(Self {
            owner_eth_balance_wei: input.owner_eth_balance_wei,
            max_wallet_wei: Some(input.wallet_cap_wei),
            signer_address: Some(input.signer_address),
            onchain_executor_owner: Some(input.executor_onchain_owner),
            bounded_session: Some(input.bounded_session),
            bounded_session_bounds: Some(input.bounded_session_bounds),
            coinbase_tipper_bytecode: input.tipper_deployed_bytecode,
            expected_tipper_codehash: expected_codehash,
            leaves_standing_position: !input.standing_position_clean,
            standing_position_residual_wei: input.standing_position_residual_wei,
            standing_position_authorized: input.standing_position_authorized,
            dry_run_state_only: false,
            session_remaining_spend_wei: Some(input.session_remaining_spend_wei),
            tipper_bytecode_verified_onchain: true,
            standing_position_verified_clean: input.standing_position_clean,
        })
    }
}

/// Alias for [`validate_live_submission_guards`] (`P0-12`).
pub fn validate_live_safety(
    cfg: &LiveSafetyConfig,
    runtime: &LiveSafetyRuntimeState,
    candidate: &WaveCandidate,
    followup: Option<&SubmissionFollowup>,
    now_ms: u64,
) -> Result<(), LiveSafetyViolation> {
    validate_live_submission_guards(cfg, runtime, candidate, followup, now_ms)
}

/// Complete Stage 6.5 fail-closed pre-submission guard evaluated prior to every live broadcast.
pub fn validate_live_submission_guards(
    cfg: &LiveSafetyConfig,
    runtime: &LiveSafetyRuntimeState,
    candidate: &WaveCandidate,
    followup: Option<&SubmissionFollowup>,
    now_ms: u64,
) -> Result<(), LiveSafetyViolation> {
    // 0. P0-12 CRITICAL INVARIANT: Dry-run runtime state can NEVER pass live broadcast validation!
    if cfg.broadcast_enabled && runtime.dry_run_state_only {
        return Err(LiveSafetyViolation::DryRunStateForbiddenForBroadcast);
    }

    // 1. Live envelope + owner balance floor + gas/value ceilings (catches dry_run && broadcast_enabled).
    validate_live_envelope(
        cfg,
        runtime.owner_eth_balance_wei,
        U256::ZERO,
        U256::from(candidate.max_fee_per_gas_wei),
    )?;

    // 2. Mandatory strict signer/owner/wallet-cap checks when broadcast_enabled == true (fail-closed on None!).
    if cfg.broadcast_enabled {
        let Some(signer) = runtime.signer_address else {
            return Err(LiveSafetyViolation::MissingVerifiedLiveEvidence {
                field: "signer_address",
                detail: "signer_address must be explicitly verified before broadcast".into(),
            });
        };
        if signer != cfg.owner_address {
            return Err(LiveSafetyViolation::SignerOwnerMismatch {
                signer,
                expected_owner: cfg.owner_address,
            });
        }
        let Some(onchain_owner) = runtime.onchain_executor_owner else {
            return Err(LiveSafetyViolation::MissingVerifiedLiveEvidence {
                field: "onchain_executor_owner",
                detail: "executor on-chain owner() must be verified before broadcast".into(),
            });
        };
        if onchain_owner != cfg.owner_address || onchain_owner != signer {
            return Err(LiveSafetyViolation::SignerOwnerMismatch {
                signer,
                expected_owner: onchain_owner,
            });
        }
        let Some(cap) = runtime.max_wallet_wei else {
            return Err(LiveSafetyViolation::MissingVerifiedLiveEvidence {
                field: "max_wallet_wei",
                detail: "explicit wallet cap <= 0.2 ETH is required before broadcast".into(),
            });
        };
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

    // 4. Bounded live session authorization + mandatory window + spend budget (fail-closed!).
    let worst_gas_cost = U256::from(candidate.gas_limit)
        .saturating_mul(U256::from(candidate.max_fee_per_gas_wei));
    if cfg.broadcast_enabled {
        if cfg.require_pending_bounded_live_session && runtime.bounded_session_bounds.is_none() {
            return Err(LiveSafetyViolation::MissingBoundedLiveSession(
                "broadcast_enabled=true requires explicit bounded_session_bounds".into(),
            ));
        }
        let Some(rem_spend) = runtime.session_remaining_spend_wei else {
            return Err(LiveSafetyViolation::MissingVerifiedLiveEvidence {
                field: "session_remaining_spend_wei",
                detail: "explicit session remaining spend budget is required before broadcast"
                    .into(),
            });
        };
        if rem_spend.is_zero() || worst_gas_cost > rem_spend {
            return Err(LiveSafetyViolation::SessionSpendBudgetExceeded {
                cumulative_plus_worst_wei: worst_gas_cost,
                max_spend_wei: rem_spend,
            });
        }
    }
    assert_bounded_live_session_window(
        cfg,
        runtime.bounded_session.as_ref(),
        runtime.bounded_session_bounds.as_ref(),
        candidate.target_block,
        worst_gas_cost,
        now_ms,
    )?;

    // 5. Verified on-chain coinbase tipper bytecode deployment check (when required and broadcasting live).
    if cfg.broadcast_enabled && cfg.require_coinbase_tipper_deployed {
        if !runtime.tipper_bytecode_verified_onchain {
            return Err(LiveSafetyViolation::MissingVerifiedLiveEvidence {
                field: "tipper_bytecode_verified_onchain",
                detail: "coinbase tipper bytecode must be verified on-chain (not hardcoded default)"
                    .into(),
            });
        }
        assert_coinbase_tipper_deployed(
            cfg,
            &runtime.coinbase_tipper_bytecode,
            runtime.expected_tipper_codehash,
        )?;
    }

    // 6. Verified standing position safety check.
    if !runtime.standing_position_authorized {
        if cfg.broadcast_enabled
            && cfg.enforce_standing_position_safety
            && !runtime.standing_position_verified_clean
        {
            return Err(LiveSafetyViolation::MissingVerifiedLiveEvidence {
                field: "standing_position_verified_clean",
                detail: "standing positions must be explicitly verified clean before broadcast"
                    .into(),
            });
        }
        standing_position_safety(
            cfg,
            candidate.profit_token,
            runtime.leaves_standing_position,
            runtime.standing_position_residual_wei,
        )?;
    }

    // 7. Mandatory attached SubmissionFollowup circuit-breaker kill-switch when broadcasting live (`P0-12`).
    if cfg.broadcast_enabled {
        let Some(f) = followup else {
            return Err(LiveSafetyViolation::MissingFollowupCircuitBreaker);
        };
        f.check_circuit_breaker()?;
    } else if let Some(f) = followup {
        f.check_circuit_breaker()?;
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn c13_1_session_spend_budget_refund_committed_spend_saturates_and_conserves_total() {
        let initial = U256::from(200_000_000_000_000_000u128); // 0.2 ETH
        let slice = U256::from(6_000_000_000_000_000u128); // 0.006 ETH
        let budget = SessionSpendBudget::new(initial);

        let g1 = budget.try_reserve(slice).expect("reserve 1");
        g1.commit();
        let g2 = budget.try_reserve(slice).expect("reserve 2");
        g2.commit();
        assert_eq!(budget.committed_wei(), slice * U256::from(2u64));
        assert_eq!(budget.remaining_wei(), initial - slice * U256::from(2u64));

        // Partial refund restores exact slice to remaining_wei.
        let r1 = budget.refund_committed_spend(slice);
        assert_eq!(r1, slice);
        assert_eq!(budget.committed_wei(), slice);
        assert_eq!(budget.remaining_wei(), initial - slice);

        // Over-refund saturates at committed_wei and never inflates remaining_wei above initial.
        let r2 = budget.refund_committed_spend(slice * U256::from(10u64));
        assert_eq!(r2, slice);
        assert_eq!(budget.committed_wei(), U256::ZERO);
        assert_eq!(budget.remaining_wei(), initial);

        // Subsequent refund on zero committed_wei returns zero cleanly.
        assert_eq!(budget.refund_committed_spend(slice), U256::ZERO);
        assert_eq!(budget.remaining_wei(), initial);
    }

    #[test]
    fn c13_3_marginal_max_spend_per_nonce_slot_and_missed_block_refund() {
        let signer = Address::repeat_byte(0xaa);
        let slot = NonceSpendSlotKey {
            signer,
            target_block: 26_740_100,
            nonce: 42,
        };
        let cap = U256::from(60_000_000_000_000_000u128); // 0.06 ETH
        let c03 = U256::from(30_000_000_000_000_000u128); // 0.03 ETH
        let c05 = U256::from(50_000_000_000_000_000u128); // 0.05 ETH
        let c04 = U256::from(40_000_000_000_000_000u128); // 0.04 ETH
        let c07 = U256::from(70_000_000_000_000_000u128); // 0.07 ETH
        let budget = SessionSpendBudget::new(cap);

        // 1. Wave 1 (0.03 ETH) -> charges 0.03 ETH.
        let g1 = budget
            .try_reserve_for_nonce_slot(slot, c03)
            .expect("reserve 0.03");
        assert_eq!(budget.reserved_wei(), c03);
        assert_eq!(budget.remaining_wei(), cap - c03);
        assert_eq!(g1.commit_returning_delta(), c03);
        assert_eq!(budget.committed_wei(), c03);
        assert_eq!(budget.reserved_wei(), U256::ZERO);

        // 2. Wave 2 (0.05 ETH) on SAME (signer, target_block, nonce) -> charges ONLY +0.02 ETH!
        let g2 = budget
            .try_reserve_for_nonce_slot(slot, c05)
            .expect("reserve 0.05");
        assert_eq!(budget.reserved_wei(), c05 - c03);
        assert_eq!(budget.remaining_wei(), cap - c05);
        assert_eq!(g2.commit_returning_delta(), c05 - c03);
        assert_eq!(budget.committed_wei(), c05);
        assert_eq!(budget.reserved_wei(), U256::ZERO);

        // 3. Wave 3 (0.04 ETH) on SAME slot -> charges 0 marginal delta (peak remains 0.05 ETH, NOT 0.12 ETH)!
        let g3 = budget
            .try_reserve_for_nonce_slot(slot, c04)
            .expect("reserve 0.04");
        assert_eq!(budget.reserved_wei(), U256::ZERO);
        assert_eq!(budget.remaining_wei(), cap - c05);
        assert_eq!(g3.commit_returning_delta(), U256::ZERO);
        assert_eq!(budget.committed_wei(), c05);
        assert_eq!(budget.slot_committed_peak_wei(slot), c05);

        // 4. Wave 4 (0.07 ETH) exceeds cap (0.06 ETH) -> fails closed!
        let err = budget
            .try_reserve_for_nonce_slot(slot, c07)
            .expect_err("0.07 ETH must exceed 0.06 ETH cap");
        assert!(matches!(
            err,
            LiveSafetyViolation::SessionSpendBudgetExceeded { .. }
        ));
        assert_eq!(budget.committed_wei(), c05);
        assert_eq!(budget.remaining_wei(), cap - c05);

        // 5. Missed block reconciliation refunds the exact 0.05 ETH peak back to remaining_wei!
        let refunded = budget.reconcile_nonce_slots(signer, slot.target_block, slot.nonce);
        assert_eq!(refunded, c05);
        assert_eq!(budget.committed_wei(), U256::ZERO);
        assert_eq!(budget.reserved_wei(), U256::ZERO);
        assert_eq!(budget.remaining_wei(), cap);

        // 6. Concurrent peak reservation definite rejection restores only the marginal delta!
        let ga = budget
            .try_reserve_for_nonce_slot(slot, c03)
            .expect("reserve a");
        let gb = budget
            .try_reserve_for_nonce_slot(slot, c05)
            .expect("reserve b");
        assert_eq!(budget.reserved_wei(), c05);
        assert_eq!(ga.commit_returning_delta(), c03);
        assert_eq!(budget.committed_wei(), c03);
        assert_eq!(budget.reserved_wei(), c05 - c03);
        gb.refund_definite_rejection();
        assert_eq!(budget.committed_wei(), c03);
        assert_eq!(budget.reserved_wei(), U256::ZERO);
        assert_eq!(budget.remaining_wei(), cap - c03);

        // 7. Confirmed nonce reconciliation keeps committed spend permanently (0 refund)!
        let conf_refund = budget.reconcile_nonce_slots(signer, slot.target_block, slot.nonce + 1);
        assert_eq!(conf_refund, U256::ZERO);
        assert_eq!(budget.committed_wei(), c03);
        assert_eq!(budget.remaining_wei(), cap - c03);
    }

    #[test]
    fn c14_1_dual_uuid_safety_slot_peak_and_partial_rejection_conservation() {
        let signer = Address::repeat_byte(0xbb);
        let slot = NonceSpendSlotKey {
            signer,
            target_block: 26_736_284,
            nonce: 100,
        };
        let cap = U256::from(60_000_000_000_000_000u128); // 0.06 ETH (< 0.04 + 0.05 = 0.09 ETH)
        let spend0 = U256::from(40_000_000_000_000_000u128); // 0.04 ETH (slot0)
        let spend1 = U256::from(50_000_000_000_000_000u128); // 0.05 ETH (slot1)
        let budget = SessionSpendBudget::new(cap);

        // Concurrent in-flight slot0 (0.04) + slot1 (0.05) on same (signer, target_block, nonce).
        let g0 = budget
            .try_reserve_for_nonce_slot(slot, spend0)
            .expect("reserve slot0");
        let g1 = budget
            .try_reserve_for_nonce_slot(slot, spend1)
            .expect("reserve slot1");
        assert_eq!(budget.reserved_wei(), spend1);
        assert_eq!(budget.slot_total_wei(slot), spend1);
        assert_eq!(budget.remaining_wei(), cap - spend1);

        // slot0 commits (0.04), slot1 gets definite rejection -> restores +0.01 ETH, keeping 0.04 ETH.
        assert_eq!(g0.commit_returning_delta(), spend0);
        g1.refund_definite_rejection();
        assert_eq!(budget.committed_wei(), spend0);
        assert_eq!(budget.reserved_wei(), U256::ZERO);
        assert_eq!(budget.remaining_wei(), cap - spend0);

        // Re-submit slot1 (0.05) and commit -> total committed is strictly max(0.04, 0.05) = 0.05 ETH.
        let g1_retry = budget
            .try_reserve_for_nonce_slot(slot, spend1)
            .expect("reserve slot1 retry");
        assert_eq!(g1_retry.commit_returning_delta(), spend1 - spend0);
        assert_eq!(budget.committed_wei(), spend1);
        assert_eq!(budget.slot_committed_peak_wei(slot), spend1);
        assert_eq!(budget.remaining_wei(), cap - spend1);

        // Missed block reconciliation refunds exact peak 0.05 ETH cleanly!
        let refunded = budget.reconcile_nonce_slots(signer, slot.target_block, slot.nonce);
        assert_eq!(refunded, spend1);
        assert_eq!(budget.committed_wei(), U256::ZERO);
        assert_eq!(budget.reserved_wei(), U256::ZERO);
        assert_eq!(budget.remaining_wei(), cap);
    }
}
