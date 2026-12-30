//! Unified injected `RuntimeClock` (`SystemClock`, `VirtualClock`, `RebasedWall1xClock`).
//!
//! Elevated to `mev-contracts` so `SearcherCore`, `mev-graph-enum`, `mev-core`, `mev-streams`,
//! `mev-submitter`, and `mev-bin` share a single injected clock abstraction.
//! Core business logic MUST NEVER call `std::time::SystemTime::now()` directly.

#![forbid(unsafe_code)]

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

/// Maximum per-frame inter-arrival gap honored by `RebasedWall1xClock` (12 seconds = 1 slot).
pub const REBASED_WALL_1X_MAX_GAP_MS: u64 = 12_000;

/// Single injected clock abstraction shared across `SearcherCore`, `HotPipelineEngine`,
/// `StateStreamRuntimeCore`, `WaveSink`, and `replay` / `accept`.
pub trait RuntimeClock: Send + Sync {
    /// Current UNIX timestamp in milliseconds.
    fn now_unix_ms(&self) -> u64;
}

/// Production live wall clock backed by `SystemTime::now()`.
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemClock;

impl RuntimeClock for SystemClock {
    #[inline]
    fn now_unix_ms(&self) -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
            .unwrap_or(0)
    }
}

/// System UNIX timestamp in nanoseconds (used strictly at telemetry / flight-recorder boundary).
#[inline]
pub fn system_now_unix_ns() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_nanos()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

/// Deterministic test and replay clock driven explicitly via `set_unix_ms` / `advance_to_ms`
/// (and legacy aliases `set_ms` / `advance_ms`).
#[derive(Debug, Default)]
pub struct VirtualClock {
    now_ms: AtomicU64,
}

impl VirtualClock {
    pub fn new(initial_unix_ms: u64) -> Self {
        Self {
            now_ms: AtomicU64::new(initial_unix_ms),
        }
    }

    /// Sets the clock directly to `unix_ms` (thread-safe).
    #[inline]
    pub fn set_unix_ms(&self, unix_ms: u64) {
        self.now_ms.store(unix_ms, Ordering::SeqCst);
    }

    /// Alias for [`Self::set_unix_ms`].
    #[inline]
    pub fn set_ms(&self, unix_ms: u64) {
        self.set_unix_ms(unix_ms);
    }

    /// Monotonically advances the clock to `max(current, target_unix_ms)` and returns the
    /// resulting timestamp (thread-safe, never moves backward).
    #[inline]
    pub fn advance_to_ms(&self, target_unix_ms: u64) -> u64 {
        let prev = self.now_ms.fetch_max(target_unix_ms, Ordering::SeqCst);
        prev.max(target_unix_ms)
    }

    /// Advances the clock by `delta_ms` and returns the new timestamp.
    #[inline]
    pub fn advance_ms(&self, delta_ms: u64) -> u64 {
        let mut cur = self.now_ms.load(Ordering::SeqCst);
        loop {
            let next = cur.saturating_add(delta_ms);
            match self
                .now_ms
                .compare_exchange_weak(cur, next, Ordering::SeqCst, Ordering::SeqCst)
            {
                Ok(_) => return next,
                Err(actual) => cur = actual,
            }
        }
    }
}

impl RuntimeClock for VirtualClock {
    #[inline]
    fn now_unix_ms(&self) -> u64 {
        self.now_ms.load(Ordering::SeqCst)
    }
}

/// Real `1x` wall-clock replay clock anchored to historical recorded timestamps.
///
/// Rebases physical wall-clock elapsed time onto the historical corpus timeline so `receivedAtMs`,
/// `quoteExpiry`, and `slotDeadline` remain faithful to real mainnet timing, while clamping any
/// inter-event recording gap exceeding `max_gap_ms` (default `REBASED_WALL_1X_MAX_GAP_MS = 12_000` ms)
/// so dead/missing-block gaps never stall replay.
#[derive(Debug)]
pub struct RebasedWall1xClock {
    base_historical_ms: AtomicU64,
    base_wall_ms: AtomicU64,
    max_gap_ms: u64,
}

impl RebasedWall1xClock {
    pub fn new(initial_historical_ms: u64, max_gap_ms: u64) -> Self {
        let clamped_gap = if max_gap_ms == 0 {
            REBASED_WALL_1X_MAX_GAP_MS
        } else {
            max_gap_ms
        };
        let wall_now = SystemClock.now_unix_ms();
        Self {
            base_historical_ms: AtomicU64::new(initial_historical_ms),
            base_wall_ms: AtomicU64::new(wall_now),
            max_gap_ms: clamped_gap,
        }
    }

    pub fn with_default_clamp(initial_historical_ms: u64) -> Self {
        Self::new(initial_historical_ms, REBASED_WALL_1X_MAX_GAP_MS)
    }

    pub fn max_gap_ms(&self) -> u64 {
        self.max_gap_ms
    }

    /// Computes how many real milliseconds should be slept before releasing `target_historical_ms`,
    /// rebasing the clock if the jump exceeds `max_gap_ms`.
    pub fn compute_sleep_and_rebase(&self, target_historical_ms: u64) -> u64 {
        let current_rebased = self.now_unix_ms();
        if target_historical_ms <= current_rebased {
            return 0;
        }
        let delta = target_historical_ms.saturating_sub(current_rebased);
        if delta > self.max_gap_ms {
            let wall_now = SystemClock.now_unix_ms();
            let shifted_base = target_historical_ms.saturating_sub(self.max_gap_ms);
            self.base_historical_ms
                .store(shifted_base, Ordering::SeqCst);
            self.base_wall_ms.store(wall_now, Ordering::SeqCst);
            return self.max_gap_ms;
        }
        delta
    }

    /// Directly snaps the clock anchor to `historical_ms` at the current wall time.
    pub fn rebase_now(&self, historical_ms: u64) {
        let wall_now = SystemClock.now_unix_ms();
        self.base_historical_ms
            .store(historical_ms, Ordering::SeqCst);
        self.base_wall_ms.store(wall_now, Ordering::SeqCst);
    }
}

impl RuntimeClock for RebasedWall1xClock {
    #[inline]
    fn now_unix_ms(&self) -> u64 {
        let wall_now = SystemClock.now_unix_ms();
        let wall_base = self.base_wall_ms.load(Ordering::SeqCst);
        let hist_base = self.base_historical_ms.load(Ordering::SeqCst);
        hist_base.saturating_add(wall_now.saturating_sub(wall_base))
    }
}
