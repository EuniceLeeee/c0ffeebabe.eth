//! Unified `O(1)` cancellation scopes and block-epoch invalidation registry
//! (`mev-core::scheduler::cancellation`).

#![forbid(unsafe_code)]

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

/// Lightweight, cheaply cloneable `O(1)` cancellation scope bound to a `block_epoch`, shared
/// `AtomicBool` token, and optional monotonic `deadline`.
#[derive(Debug, Clone)]
pub struct CancellationScope {
    pub block_epoch: u64,
    pub cancel_token: Arc<AtomicBool>,
    pub deadline: Option<Instant>,
}

impl CancellationScope {
    /// Creates a fresh active cancellation scope at `block_epoch` with optional `deadline`.
    pub fn new(block_epoch: u64, deadline: Option<Instant>) -> Self {
        Self {
            block_epoch,
            cancel_token: Arc::new(AtomicBool::new(false)),
            deadline,
        }
    }

    /// Wraps an existing externally owned `cancel_token` (e.g. from `OpportunityTask`).
    pub fn with_token(
        block_epoch: u64,
        cancel_token: Arc<AtomicBool>,
        deadline: Option<Instant>,
    ) -> Self {
        Self {
            block_epoch,
            cancel_token,
            deadline,
        }
    }

    /// Derives a child scope sharing the same `cancel_token` and `block_epoch`, tightening the
    /// deadline to the earlier of parent and child deadlines.
    pub fn child_with_deadline(&self, deadline: Option<Instant>) -> Self {
        let merged = match (self.deadline, deadline) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };
        Self {
            block_epoch: self.block_epoch,
            cancel_token: Arc::clone(&self.cancel_token),
            deadline: merged,
        }
    }

    /// Triggers immediate `O(1)` cancellation across all holders of this scope.
    #[inline]
    pub fn cancel(&self) {
        self.cancel_token.store(true, Ordering::Release);
    }

    /// Returns `true` iff this scope's `cancel_token` has been triggered.
    #[inline]
    pub fn is_cancelled(&self) -> bool {
        self.cancel_token.load(Ordering::Acquire)
    }

    /// Returns `true` iff this scope's optional monotonic deadline has elapsed.
    #[inline]
    pub fn is_deadline_expired(&self) -> bool {
        self.deadline.is_some_and(|d| Instant::now() >= d)
    }

    /// Returns `true` if either cancelled or deadline-expired.
    #[inline]
    pub fn is_stopped(&self) -> bool {
        self.is_cancelled() || self.is_deadline_expired()
    }

    /// Returns `true` iff `current_epoch` has moved past this scope's `block_epoch`.
    #[inline]
    pub fn is_stale_for_epoch(&self, current_epoch: u64) -> bool {
        self.block_epoch < current_epoch
    }

    #[inline]
    pub fn token(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.cancel_token)
    }

    #[inline]
    pub fn deadline(&self) -> Option<Instant> {
        self.deadline
    }

    #[inline]
    pub fn block_epoch(&self) -> u64 {
        self.block_epoch
    }
}

/// Tracks the current monotonic head `block_epoch` and cancels all registered scopes from older
/// epochs immediately when a new head arrives (critical for `Tier 3 BlockScan` and stale frames).
#[derive(Debug, Default)]
pub struct EpochCancellationRegistry {
    current_epoch: AtomicU64,
    tracked_scopes: Mutex<Vec<(u64, Arc<AtomicBool>)>>,
}

impl EpochCancellationRegistry {
    pub fn new(initial_epoch: u64) -> Self {
        Self {
            current_epoch: AtomicU64::new(initial_epoch),
            tracked_scopes: Mutex::new(Vec::new()),
        }
    }

    #[inline]
    pub fn current_epoch(&self) -> u64 {
        self.current_epoch.load(Ordering::Acquire)
    }

    /// Registers a scope's cancel token for automatic cancellation on future head epochs.
    /// If `scope.block_epoch < current_epoch`, cancels it immediately.
    pub fn register_scope(&self, scope: &CancellationScope) {
        let cur = self.current_epoch.load(Ordering::Acquire);
        if scope.block_epoch < cur {
            scope.cancel();
            return;
        }
        let mut guard = self
            .tracked_scopes
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        // Prune already-cancelled tokens so memory stays strictly bounded.
        guard.retain(|(_, tok)| !tok.load(Ordering::Acquire) && Arc::strong_count(tok) > 1);
        // Re-check epoch under lock in case `advance_epoch` raced before we inserted.
        let latest = self.current_epoch.load(Ordering::Acquire);
        if scope.block_epoch < latest {
            scope.cancel();
            return;
        }
        guard.push((scope.block_epoch, Arc::clone(&scope.cancel_token)));
    }

    /// Advances the head epoch monotonically to `new_epoch` and immediately cancels every
    /// registered scope whose `block_epoch < new_epoch`. Returns the count of newly cancelled scopes.
    pub fn advance_epoch(&self, new_epoch: u64) -> usize {
        let prev = self.current_epoch.fetch_max(new_epoch, Ordering::AcqRel);
        let effective = prev.max(new_epoch);
        let mut guard = self
            .tracked_scopes
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut cancelled = 0usize;
        guard.retain(|(epoch, tok)| {
            if *epoch < effective {
                if !tok.swap(true, Ordering::AcqRel) {
                    cancelled += 1;
                }
                false
            } else {
                !tok.load(Ordering::Acquire) && Arc::strong_count(tok) > 1
            }
        });
        cancelled
    }
}
