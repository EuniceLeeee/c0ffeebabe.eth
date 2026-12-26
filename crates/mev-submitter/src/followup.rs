//! Stage 6.5 Submission Follow-Up, Receipt/Inclusion Tracking, Realized Net PnL Accounting,
//! and Fail-Closed Circuit-Breaker Kill-Switch (`#![forbid(unsafe_code)]`).
//!
//! Hard invariants:
//! - ZERO `std::time::SystemTime::now()` — all timestamps come from caller / injected `RuntimeClock`.
//! - ZERO runtime `.unwrap()` / `.expect()`.
//! - Latching fail-closed circuit-breaker trips on consecutive losses, consecutive reverts,
//!   cumulative realized loss threshold, owner ETH balance drop, or manual kill-switch.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, VecDeque};
use std::sync::{Mutex, MutexGuard};

use alloy_primitives::{B256, I256, U256};
use mev_contracts::{RuntimeClock, WaveChannelKind};

use crate::safety::LiveSafetyViolation;

const MAX_OBSERVED_HEADS: usize = 512;

#[inline]
fn lock_unpoisoned<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Fail-closed circuit-breaker thresholds controlling the live kill-switch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CircuitBreakerConfig {
    /// Trip after this many consecutive realized net-negative inclusions (`0` disables count check).
    pub max_consecutive_losses: u32,
    /// Trip after this many consecutive on-chain reverted inclusions (`0` disables count check).
    pub max_consecutive_reverts: u32,
    /// Trip if cumulative realized net PnL drops to or below `-max_cumulative_loss_wei`.
    pub max_cumulative_loss_wei: U256,
    /// Trip if observed owner ETH balance drops from baseline by `>= max_balance_drop_wei`.
    pub max_balance_drop_wei: U256,
    /// Trip if observed owner ETH balance falls strictly below `min_owner_balance_floor_wei`.
    pub min_owner_balance_floor_wei: U256,
}

impl Default for CircuitBreakerConfig {
    fn default() -> Self {
        Self {
            max_consecutive_losses: 3,
            max_consecutive_reverts: 2,
            max_cumulative_loss_wei: U256::from(20_000_000_000_000_000u128), // 0.02 ETH
            max_balance_drop_wei: U256::from(50_000_000_000_000_000u128),    // 0.05 ETH
            min_owner_balance_floor_wei: U256::ZERO,
        }
    }
}

/// Exact reason why the circuit-breaker kill-switch tripped.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CircuitBreakerTripReason {
    ConsecutiveLosses {
        count: u32,
        limit: u32,
    },
    ConsecutiveReverts {
        count: u32,
        limit: u32,
    },
    CumulativeLossExceeded {
        cumulative_net_pnl_wei: I256,
        max_loss_wei: U256,
    },
    BalanceDropExceeded {
        baseline_wei: U256,
        observed_wei: U256,
        drop_wei: U256,
        max_drop_wei: U256,
    },
    BalanceBelowFloor {
        observed_wei: U256,
        floor_wei: U256,
    },
    SpendCapExceeded {
        cumulative_spend_wei: U256,
        max_spend_wei: U256,
    },
    ManualKillSwitch {
        reason: String,
    },
}

impl std::fmt::Display for CircuitBreakerTripReason {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::ConsecutiveLosses { count, limit } => {
                write!(f, "consecutive_losses={count} reached limit={limit}")
            }
            Self::ConsecutiveReverts { count, limit } => {
                write!(f, "consecutive_reverts={count} reached limit={limit}")
            }
            Self::CumulativeLossExceeded {
                cumulative_net_pnl_wei,
                max_loss_wei,
            } => write!(
                f,
                "cumulative_net_pnl_wei={cumulative_net_pnl_wei} breached max_loss_wei={max_loss_wei}"
            ),
            Self::BalanceDropExceeded {
                baseline_wei,
                observed_wei,
                drop_wei,
                max_drop_wei,
            } => write!(
                f,
                "owner_balance_drop={drop_wei} (baseline={baseline_wei} observed={observed_wei}) >= max_drop={max_drop_wei}"
            ),
            Self::BalanceBelowFloor {
                observed_wei,
                floor_wei,
            } => write!(
                f,
                "owner_balance={observed_wei} below floor={floor_wei}"
            ),
            Self::SpendCapExceeded {
                cumulative_spend_wei,
                max_spend_wei,
            } => write!(
                f,
                "cumulative_spend_wei={cumulative_spend_wei} exceeded spend_cap_wei={max_spend_wei}"
            ),
            Self::ManualKillSwitch { reason } => write!(f, "manual_kill_switch: {reason}"),
        }
    }
}

/// Registered submission awaiting inclusion / receipt confirmation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrackedSubmission {
    pub tx_hash: B256,
    pub target_block: u64,
    pub logical_replacement_uuid: String,
    pub channel: WaveChannelKind,
    pub expected_net_profit_wei: U256,
    pub worst_gas_cost_wei: U256,
    pub submitted_at_ms: u64,
    pub settled: bool,
}

/// On-chain inclusion/receipt outcome fed into [`SubmissionFollowup::record_receipt`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReceiptOutcome {
    IncludedSuccess {
        mined_block: u64,
        gas_used: u64,
        effective_gas_price_wei: u128,
        realized_gross_profit_wei: U256,
        coinbase_bribe_paid_wei: U256,
    },
    IncludedRevert {
        mined_block: u64,
        gas_used: u64,
        effective_gas_price_wei: u128,
    },
    NotIncluded {
        blocks_waited: u64,
    },
}

/// Immutable finalized receipt & realized PnL accounting record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettledReceiptRecord {
    pub tx_hash: B256,
    pub target_block: u64,
    pub mined_block: Option<u64>,
    pub included: bool,
    pub reverted: bool,
    pub gas_cost_wei: U256,
    pub coinbase_bribe_paid_wei: U256,
    pub realized_gross_profit_wei: U256,
    pub realized_net_pnl_wei: I256,
    pub recorded_at_ms: u64,
}

/// Read-only point-in-time snapshot of [`SubmissionFollowup`] accounting & circuit-breaker state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FollowupSnapshot {
    pub total_submitted: u64,
    pub total_included_success: u64,
    pub total_included_revert: u64,
    pub total_not_included: u64,
    /// Orders reconciled as nonce-consumed on-chain during head reconciliation (`P0-13`).
    pub total_reconciled_confirmed: u64,
    /// Highest canonical head block reconciled via `record_onchain_head_reconciliation` (`P0-13`).
    pub last_reconciled_head_block: u64,
    pub consecutive_losses: u32,
    pub consecutive_reverts: u32,
    pub cumulative_realized_net_pnl_wei: I256,
    pub cumulative_committed_spend_wei: U256,
    pub max_spend_cap_wei: Option<U256>,
    pub baseline_balance_wei: Option<U256>,
    pub latest_balance_wei: Option<U256>,
    pub tripped_reason: Option<CircuitBreakerTripReason>,
    pub tripped_at_ms: Option<u64>,
}

#[derive(Debug)]
struct FollowupInner {
    cfg: CircuitBreakerConfig,
    tracked: BTreeMap<B256, TrackedSubmission>,
    settled_history: Vec<SettledReceiptRecord>,
    observed_heads: VecDeque<String>,
    total_submitted: u64,
    total_included_success: u64,
    total_included_revert: u64,
    total_not_included: u64,
    total_reconciled_confirmed: u64,
    last_reconciled_head_block: u64,
    consecutive_losses: u32,
    consecutive_reverts: u32,
    cumulative_realized_net_pnl_wei: I256,
    cumulative_committed_spend_wei: U256,
    max_spend_cap_wei: Option<U256>,
    baseline_balance_wei: Option<U256>,
    latest_balance_wei: Option<U256>,
    tripped_reason: Option<CircuitBreakerTripReason>,
    tripped_at_ms: Option<u64>,
}

/// Stage 6.5 submission follow-up, realized net PnL ledger, and fail-closed circuit-breaker.
pub struct SubmissionFollowup {
    inner: Mutex<FollowupInner>,
}

fn u256_to_i256_saturating(v: U256) -> I256 {
    I256::try_from(v).unwrap_or(I256::MAX)
}

impl SubmissionFollowup {
    pub fn new(cfg: CircuitBreakerConfig, baseline_balance_wei: Option<U256>) -> Self {
        Self {
            inner: Mutex::new(FollowupInner {
                cfg,
                tracked: BTreeMap::new(),
                settled_history: Vec::new(),
                observed_heads: VecDeque::new(),
                total_submitted: 0,
                total_included_success: 0,
                total_included_revert: 0,
                total_not_included: 0,
                total_reconciled_confirmed: 0,
                last_reconciled_head_block: 0,
                consecutive_losses: 0,
                consecutive_reverts: 0,
                cumulative_realized_net_pnl_wei: I256::ZERO,
                cumulative_committed_spend_wei: U256::ZERO,
                max_spend_cap_wei: None,
                baseline_balance_wei,
                latest_balance_wei: baseline_balance_wei,
                tripped_reason: None,
                tripped_at_ms: None,
            }),
        }
    }

    /// Configures an explicit cumulative spend cap (wei) enforced by the circuit-breaker (`P0-12`).
    pub fn with_spend_cap(self, max_spend_cap_wei: U256) -> Self {
        self.set_spend_cap(max_spend_cap_wei);
        self
    }

    /// Updates the cumulative spend cap (wei) enforced by the circuit-breaker (`P0-12`).
    pub fn set_spend_cap(&self, max_spend_cap_wei: U256) {
        let mut g = lock_unpoisoned(&self.inner);
        g.max_spend_cap_wei = Some(max_spend_cap_wei);
    }

    /// Records committed spend (on `Submitted` or `RemoteOrderUnknown`) and trips the
    /// circuit-breaker if the configured spend cap is reached or exceeded (`P0-12`).
    pub fn record_committed_spend(&self, spent_wei: U256, now_ms: u64) {
        let mut g = lock_unpoisoned(&self.inner);
        g.cumulative_committed_spend_wei = g.cumulative_committed_spend_wei.saturating_add(spent_wei);
        Self::evaluate_breakers_locked(&mut g, now_ms);
    }

    pub fn cumulative_committed_spend_wei(&self) -> U256 {
        lock_unpoisoned(&self.inner).cumulative_committed_spend_wei
    }

    /// Registers a newly dispatched transaction for receipt/inclusion follow-up.
    pub fn register_submission(&self, sub: TrackedSubmission) {
        let mut g = lock_unpoisoned(&self.inner);
        if g.tracked.insert(sub.tx_hash, sub).is_none() {
            g.total_submitted = g.total_submitted.saturating_add(1);
        }
    }

    /// Records a receipt or non-inclusion observation, updates realized net PnL, and evaluates
    /// circuit-breaker kill-switch rules atomically.
    pub fn record_receipt(
        &self,
        tx_hash: B256,
        outcome: ReceiptOutcome,
        now_ms: u64,
    ) -> SettledReceiptRecord {
        let mut g = lock_unpoisoned(&self.inner);
        let target_block = g
            .tracked
            .get_mut(&tx_hash)
            .map(|t| {
                t.settled = true;
                t.target_block
            })
            .unwrap_or(0);

        let record = match outcome {
            ReceiptOutcome::IncludedSuccess {
                mined_block,
                gas_used,
                effective_gas_price_wei,
                realized_gross_profit_wei,
                coinbase_bribe_paid_wei,
            } => {
                let gas_cost_wei =
                    U256::from(gas_used).saturating_mul(U256::from(effective_gas_price_wei));
                let total_cost_wei = gas_cost_wei.saturating_add(coinbase_bribe_paid_wei);
                let realized_net_pnl_wei = u256_to_i256_saturating(realized_gross_profit_wei)
                    .saturating_sub(u256_to_i256_saturating(total_cost_wei));
                g.total_included_success = g.total_included_success.saturating_add(1);
                g.consecutive_reverts = 0;
                g.cumulative_realized_net_pnl_wei = g
                    .cumulative_realized_net_pnl_wei
                    .saturating_add(realized_net_pnl_wei);
                if realized_net_pnl_wei < I256::ZERO {
                    g.consecutive_losses = g.consecutive_losses.saturating_add(1);
                } else {
                    g.consecutive_losses = 0;
                }
                SettledReceiptRecord {
                    tx_hash,
                    target_block,
                    mined_block: Some(mined_block),
                    included: true,
                    reverted: false,
                    gas_cost_wei,
                    coinbase_bribe_paid_wei,
                    realized_gross_profit_wei,
                    realized_net_pnl_wei,
                    recorded_at_ms: now_ms,
                }
            }
            ReceiptOutcome::IncludedRevert {
                mined_block,
                gas_used,
                effective_gas_price_wei,
            } => {
                let gas_cost_wei =
                    U256::from(gas_used).saturating_mul(U256::from(effective_gas_price_wei));
                let realized_net_pnl_wei =
                    I256::ZERO.saturating_sub(u256_to_i256_saturating(gas_cost_wei));
                g.total_included_revert = g.total_included_revert.saturating_add(1);
                g.consecutive_reverts = g.consecutive_reverts.saturating_add(1);
                g.consecutive_losses = g.consecutive_losses.saturating_add(1);
                g.cumulative_realized_net_pnl_wei = g
                    .cumulative_realized_net_pnl_wei
                    .saturating_add(realized_net_pnl_wei);
                SettledReceiptRecord {
                    tx_hash,
                    target_block,
                    mined_block: Some(mined_block),
                    included: true,
                    reverted: true,
                    gas_cost_wei,
                    coinbase_bribe_paid_wei: U256::ZERO,
                    realized_gross_profit_wei: U256::ZERO,
                    realized_net_pnl_wei,
                    recorded_at_ms: now_ms,
                }
            }
            ReceiptOutcome::NotIncluded { .. } => {
                g.total_not_included = g.total_not_included.saturating_add(1);
                SettledReceiptRecord {
                    tx_hash,
                    target_block,
                    mined_block: None,
                    included: false,
                    reverted: false,
                    gas_cost_wei: U256::ZERO,
                    coinbase_bribe_paid_wei: U256::ZERO,
                    realized_gross_profit_wei: U256::ZERO,
                    realized_net_pnl_wei: I256::ZERO,
                    recorded_at_ms: now_ms,
                }
            }
        };

        g.settled_history.push(record.clone());
        Self::evaluate_breakers_locked(&mut g, now_ms);
        record
    }

    /// Records a receipt using the injected `RuntimeClock`.
    pub fn record_receipt_clocked(
        &self,
        tx_hash: B256,
        outcome: ReceiptOutcome,
        clock: &dyn RuntimeClock,
    ) -> SettledReceiptRecord {
        self.record_receipt(tx_hash, outcome, clock.now_unix_ms())
    }

    /// Observes a live owner ETH balance reading and evaluates balance-drop & floor circuit-breakers.
    pub fn record_wallet_balance(&self, balance_wei: U256, now_ms: u64) {
        let mut g = lock_unpoisoned(&self.inner);
        if g.baseline_balance_wei.is_none() {
            g.baseline_balance_wei = Some(balance_wei);
        }
        g.latest_balance_wei = Some(balance_wei);
        Self::evaluate_breakers_locked(&mut g, now_ms);
    }

    /// Returns `true` if `tx_hash` has already been settled via `record_receipt` or head reconciliation.
    pub fn is_settled(&self, tx_hash: B256) -> bool {
        let g = lock_unpoisoned(&self.inner);
        g.tracked.get(&tx_hash).is_some_and(|t| t.settled)
            || g.settled_history.iter().any(|r| r.tx_hash == tx_hash)
    }

    /// Feeds canonical head reconciliation telemetry into `SubmissionFollowup` atomically (`P0-13`):
    /// - Notes `head_block` and updates `last_reconciled_head_block`;
    /// - Marks nonce-confirmed transactions settled and increments `total_reconciled_confirmed`
    ///   without fabricating synthetic profit/revert receipts;
    /// - Records aged unincluded orders as `NotIncluded` (skipping any already settled);
    /// - Updates live `owner_eth_balance_wei` and evaluates all circuit-breaker kill-switches!
    ///
    /// Returns `(newly_confirmed_count, newly_dropped_count)`.
    pub fn record_onchain_head_reconciliation(
        &self,
        head_block: u64,
        confirmed_tx_hashes: &[B256],
        dropped_aged: &[(B256, u64)],
        owner_eth_balance_wei: U256,
        now_ms: u64,
    ) -> (u64, u64) {
        let mut g = lock_unpoisoned(&self.inner);
        if head_block > 0 {
            let key = format!("{head_block}:unknown:reconcile_onchain_head");
            if !g.observed_heads.iter().any(|k| k == &key) {
                if g.observed_heads.len() >= MAX_OBSERVED_HEADS {
                    g.observed_heads.pop_front();
                }
                g.observed_heads.push_back(key);
            }
            g.last_reconciled_head_block = g.last_reconciled_head_block.max(head_block);
        }

        let mut newly_confirmed = 0u64;
        for &tx_hash in confirmed_tx_hashes {
            let already_settled = g.tracked.get(&tx_hash).is_some_and(|t| t.settled)
                || g.settled_history.iter().any(|r| r.tx_hash == tx_hash);
            if !already_settled {
                if let Some(tracked) = g.tracked.get_mut(&tx_hash) {
                    tracked.settled = true;
                }
                g.total_reconciled_confirmed = g.total_reconciled_confirmed.saturating_add(1);
                newly_confirmed = newly_confirmed.saturating_add(1);
            }
        }

        let mut newly_dropped = 0u64;
        for &(tx_hash, target_block) in dropped_aged {
            let already_settled = g.tracked.get(&tx_hash).is_some_and(|t| t.settled)
                || g.settled_history.iter().any(|r| r.tx_hash == tx_hash);
            if !already_settled {
                let resolved_target = g
                    .tracked
                    .get_mut(&tx_hash)
                    .map(|t| {
                        t.settled = true;
                        t.target_block
                    })
                    .unwrap_or(target_block);
                g.total_not_included = g.total_not_included.saturating_add(1);
                g.settled_history.push(SettledReceiptRecord {
                    tx_hash,
                    target_block: resolved_target,
                    mined_block: None,
                    included: false,
                    reverted: false,
                    gas_cost_wei: U256::ZERO,
                    coinbase_bribe_paid_wei: U256::ZERO,
                    realized_gross_profit_wei: U256::ZERO,
                    realized_net_pnl_wei: I256::ZERO,
                    recorded_at_ms: now_ms,
                });
                newly_dropped = newly_dropped.saturating_add(1);
            }
        }

        if g.baseline_balance_wei.is_none() {
            g.baseline_balance_wei = Some(owner_eth_balance_wei);
        }
        g.latest_balance_wei = Some(owner_eth_balance_wei);
        Self::evaluate_breakers_locked(&mut g, now_ms);
        (newly_confirmed, newly_dropped)
    }

    /// Manually latches the emergency kill-switch.
    pub fn trip_manual(&self, reason: impl Into<String>, now_ms: u64) {
        let mut g = lock_unpoisoned(&self.inner);
        if g.tripped_reason.is_none() {
            g.tripped_reason = Some(CircuitBreakerTripReason::ManualKillSwitch {
                reason: reason.into(),
            });
            g.tripped_at_ms = Some(now_ms);
        }
    }

    /// Records an advisory local head observation (bounded ring of 512 unique keys, matching TS `noteHead`).
    pub fn note_head(&self, block_number: u64, block_hash: Option<B256>, transport: &str) -> bool {
        if block_number == 0 {
            return false;
        }
        let hash_part = block_hash
            .map(|h| format!("{h:#x}"))
            .unwrap_or_else(|| "unknown".to_string());
        let key = format!("{block_number}:{hash_part}:{transport}");
        let mut g = lock_unpoisoned(&self.inner);
        if g.observed_heads.iter().any(|k| k == &key) {
            return false;
        }
        if g.observed_heads.len() >= MAX_OBSERVED_HEADS {
            g.observed_heads.pop_front();
        }
        g.observed_heads.push_back(key);
        true
    }

    /// Fail-closed check: returns `Err(LiveSafetyViolation::CircuitBreakerTripped)` if tripped.
    pub fn check_circuit_breaker(&self) -> Result<(), LiveSafetyViolation> {
        let g = lock_unpoisoned(&self.inner);
        if let Some(ref reason) = g.tripped_reason {
            return Err(LiveSafetyViolation::CircuitBreakerTripped {
                reason: reason.to_string(),
            });
        }
        Ok(())
    }

    pub fn is_tripped(&self) -> bool {
        lock_unpoisoned(&self.inner).tripped_reason.is_some()
    }

    pub fn snapshot(&self) -> FollowupSnapshot {
        let g = lock_unpoisoned(&self.inner);
        FollowupSnapshot {
            total_submitted: g.total_submitted,
            total_included_success: g.total_included_success,
            total_included_revert: g.total_included_revert,
            total_not_included: g.total_not_included,
            total_reconciled_confirmed: g.total_reconciled_confirmed,
            last_reconciled_head_block: g.last_reconciled_head_block,
            consecutive_losses: g.consecutive_losses,
            consecutive_reverts: g.consecutive_reverts,
            cumulative_realized_net_pnl_wei: g.cumulative_realized_net_pnl_wei,
            cumulative_committed_spend_wei: g.cumulative_committed_spend_wei,
            max_spend_cap_wei: g.max_spend_cap_wei,
            baseline_balance_wei: g.baseline_balance_wei,
            latest_balance_wei: g.latest_balance_wei,
            tripped_reason: g.tripped_reason.clone(),
            tripped_at_ms: g.tripped_at_ms,
        }
    }

    pub fn settled_history(&self) -> Vec<SettledReceiptRecord> {
        lock_unpoisoned(&self.inner).settled_history.clone()
    }

    fn evaluate_breakers_locked(g: &mut FollowupInner, now_ms: u64) {
        if g.tripped_reason.is_some() {
            return;
        }
        if g.cfg.max_consecutive_reverts > 0
            && g.consecutive_reverts >= g.cfg.max_consecutive_reverts
        {
            g.tripped_reason = Some(CircuitBreakerTripReason::ConsecutiveReverts {
                count: g.consecutive_reverts,
                limit: g.cfg.max_consecutive_reverts,
            });
            g.tripped_at_ms = Some(now_ms);
            return;
        }
        if g.cfg.max_consecutive_losses > 0 && g.consecutive_losses >= g.cfg.max_consecutive_losses
        {
            g.tripped_reason = Some(CircuitBreakerTripReason::ConsecutiveLosses {
                count: g.consecutive_losses,
                limit: g.cfg.max_consecutive_losses,
            });
            g.tripped_at_ms = Some(now_ms);
            return;
        }
        if !g.cfg.max_cumulative_loss_wei.is_zero() {
            let neg_limit =
                I256::ZERO.saturating_sub(u256_to_i256_saturating(g.cfg.max_cumulative_loss_wei));
            if g.cumulative_realized_net_pnl_wei <= neg_limit {
                g.tripped_reason = Some(CircuitBreakerTripReason::CumulativeLossExceeded {
                    cumulative_net_pnl_wei: g.cumulative_realized_net_pnl_wei,
                    max_loss_wei: g.cfg.max_cumulative_loss_wei,
                });
                g.tripped_at_ms = Some(now_ms);
                return;
            }
        }
        if let Some(cap) = g.max_spend_cap_wei {
            if !cap.is_zero() && g.cumulative_committed_spend_wei >= cap {
                g.tripped_reason = Some(CircuitBreakerTripReason::SpendCapExceeded {
                    cumulative_spend_wei: g.cumulative_committed_spend_wei,
                    max_spend_wei: cap,
                });
                g.tripped_at_ms = Some(now_ms);
                return;
            }
        }
        if let Some(observed) = g.latest_balance_wei {
            if !g.cfg.min_owner_balance_floor_wei.is_zero()
                && observed < g.cfg.min_owner_balance_floor_wei
            {
                g.tripped_reason = Some(CircuitBreakerTripReason::BalanceBelowFloor {
                    observed_wei: observed,
                    floor_wei: g.cfg.min_owner_balance_floor_wei,
                });
                g.tripped_at_ms = Some(now_ms);
                return;
            }
            if !g.cfg.max_balance_drop_wei.is_zero() {
                if let Some(baseline) = g.baseline_balance_wei {
                    if baseline > observed {
                        let drop = baseline - observed;
                        if drop >= g.cfg.max_balance_drop_wei {
                            g.tripped_reason = Some(CircuitBreakerTripReason::BalanceDropExceeded {
                                baseline_wei: baseline,
                                observed_wei: observed,
                                drop_wei: drop,
                                max_drop_wei: g.cfg.max_balance_drop_wei,
                            });
                            g.tripped_at_ms = Some(now_ms);
                        }
                    }
                }
            }
        }
    }
}

/// Host NTP/chrony clock reading parsed from `chronyc -n -c tracking` CSV output
/// (pure port of `parseChronyTracking` in `listener/src/shared/submission-followup.ts`).
#[derive(Debug, Clone, PartialEq)]
pub struct ClockReading {
    pub status: ClockSyncStatus,
    pub system_time_offset_seconds: Option<f64>,
    pub last_offset_seconds: Option<f64>,
    pub rms_offset_seconds: Option<f64>,
    pub root_delay_seconds: Option<f64>,
    pub root_dispersion_seconds: Option<f64>,
    pub reference_updated_at_ms: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClockSyncStatus {
    Synchronized,
    Unsynchronized,
    Unavailable,
}

impl ClockReading {
    pub const fn unavailable() -> Self {
        Self {
            status: ClockSyncStatus::Unavailable,
            system_time_offset_seconds: None,
            last_offset_seconds: None,
            rms_offset_seconds: None,
            root_delay_seconds: None,
            root_dispersion_seconds: None,
            reference_updated_at_ms: None,
        }
    }
}

/// Parses `chronyc -n -c tracking` CSV without leaking host IP/refID fields.
pub fn parse_chrony_tracking(text: &str) -> ClockReading {
    let fields: Vec<&str> = text.trim().split(',').collect();
    if fields.len() != 14 {
        return ClockReading::unavailable();
    }
    let parse_f = |idx: usize| -> Option<f64> {
        let s = fields.get(idx)?.trim();
        if s.is_empty() {
            return None;
        }
        let v = s.parse::<f64>().ok()?;
        v.is_finite().then_some(v)
    };
    let (
        Some(stratum),
        Some(reference),
        Some(system),
        Some(last),
        Some(rms),
        Some(delay),
        Some(dispersion),
    ) = (
        parse_f(2),
        parse_f(3),
        parse_f(4),
        parse_f(5),
        parse_f(6),
        parse_f(10),
        parse_f(11),
    )
    else {
        return ClockReading::unavailable();
    };
    if stratum.fract() != 0.0
        || !(0.0..=16.0).contains(&stratum)
        || reference < 0.0
        || rms < 0.0
        || delay < 0.0
        || dispersion < 0.0
    {
        return ClockReading::unavailable();
    }
    let status = if fields[13] == "Normal" && stratum > 0.0 && stratum < 16.0 {
        ClockSyncStatus::Synchronized
    } else {
        ClockSyncStatus::Unsynchronized
    };
    ClockReading {
        status,
        system_time_offset_seconds: Some(system),
        last_offset_seconds: Some(last),
        rms_offset_seconds: Some(rms),
        root_delay_seconds: Some(delay),
        root_dispersion_seconds: Some(dispersion),
        reference_updated_at_ms: Some(reference * 1000.0),
    }
}
