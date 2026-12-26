//! Live-First 6-stream + Replay `OrderflowFeed` suite (`live | replay | accept`).
//!
//! Covers ALL 6 production streams + offline Replay:
//! 1. [`StateStreamOrderflowFeed`] (`HighPriority`, pure `ws_stream` TLS `wss://` + `QuoteVersionTracker` `P0-11` + Latest-Wins + `< 1 ms` preemption)
//! 2. [`PublicMempoolOrderflowFeed`] (`BestEffortMempool`, Reth WS `newPendingTransactions` + R-29 bounded semaphore + high-watermark drop)
//! 3. [`MevBlockerOrderflowFeed`] (`BestEffortMempool`, MEV-Blocker WS/SSE hint stream)
//! 4. [`ServoOrderflowFeed`] (`HighPriority`, SERVO 2.0 WS/RPC stream preserving payload `target_block`)
//! 5. [`MevShareOrderflowFeed`] (`HighPriority`, Flashbots MEV-Share SSE hint stream)
//! 6. [`ClaimOrderflowFeed`] (`BestEffortMempool`, head / `ClaimTouchBindings`-driven Claim emitter preserving payload `target_block`)
//! 7. [`ReplayOrderflowFeed`] (Stage 0 `state-stream-frames*.jsonl` & `orderflow-journal/*.bin` under `Sequential`, `EventOverlap`, and `Wall1x` via injected `RebasedWall1xClock`)
//!
//! Multiplexed cleanly by [`UnifiedOrderflowFeed`] with strict R-29 `HighPriority`-first
//! scheduling and Step 1 Stage 6.5.4 graceful `stop_ingress()`.

#![forbid(unsafe_code)]

pub mod claim;
pub mod mev_blocker;
pub mod mev_share;
pub mod public_mempool;
pub mod replay;
pub mod servo;
pub mod state_stream;

use std::collections::{BTreeSet, VecDeque};
use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::task::Poll;

use mev_contracts::{
    BoxFuture, HotPoolTier, OrderflowEvent, OrderflowFeed, OrderflowStreamKind, RuntimeClock,
};
use tokio::sync::Notify;

pub use claim::{
    ClaimFeedConfig, ClaimFeedMetrics, ClaimLogIdentity, ClaimLogTriggerEvent, ClaimOrderflowFeed,
    ClaimTargetRegistration, ClaimTriggerHandle,
};
pub use mev_blocker::{
    assert_mev_blocker_endpoint_allowed, MevBlockerFeedConfig, MevBlockerFeedMetrics,
    MevBlockerOrderflowFeed, DEFAULT_MEV_BLOCKER_WS_URL,
};
pub use mev_share::{
    assert_mev_share_endpoint_allowed, MevShareFeedConfig, MevShareFeedMetrics,
    MevShareOrderflowFeed, DEFAULT_MEV_SHARE_SSE_URL,
};
pub use public_mempool::{
    parse_pending_tx_payload, PublicMempoolFeedConfig, PublicMempoolFeedMetrics,
    PublicMempoolOrderflowFeed,
};
pub use replay::{
    OrderflowPayloadSidecarRecord, ReplayOrderflowFeed, ReplayOrderflowMetrics,
    ReplayOrderflowOptions,
};
pub use servo::{
    assert_servo_endpoint_allowed, ServoFeedConfig, ServoFeedMetrics, ServoOrderflowFeed,
    DEFAULT_SERVO_WS_URL,
};
pub use state_stream::{StateStreamFeedConfig, StateStreamOrderflowFeed, StateStreamStopHandle};

/// Telemetry snapshot for [`UnifiedOrderflowFeed`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UnifiedOrderflowMetrics {
    pub high_priority_emitted: u64,
    pub best_effort_emitted: u64,
    pub static_queue_emitted: u64,
    pub active_child_feeds: usize,
    pub stopped: bool,
}

/// Cloneable stop handle triggering Step 1 graceful `stop_ingress()` on [`UnifiedOrderflowFeed`].
#[derive(Clone)]
pub struct OrderflowStopHandle {
    stopped: Arc<AtomicBool>,
    stop_notify: Arc<Notify>,
}

impl OrderflowStopHandle {
    pub fn stop_ingress(&self) {
        self.stopped.store(true, Ordering::Release);
        self.stop_notify.notify_waiters();
    }

    pub fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::Acquire)
    }
}

struct ChildFeedEntry {
    feed: Box<dyn OrderflowFeed>,
    is_high_priority: bool,
    exhausted: bool,
}

/// Fluent builder for [`UnifiedOrderflowFeed`] multiplexing any subset of live/replay feeds.
#[derive(Default)]
pub struct UnifiedOrderflowFeedBuilder {
    feeds: Vec<Box<dyn OrderflowFeed>>,
    static_events: Vec<OrderflowEvent>,
}

impl UnifiedOrderflowFeedBuilder {
    pub fn add_feed(mut self, feed: Box<dyn OrderflowFeed>) -> Self {
        self.feeds.push(feed);
        self
    }

    pub fn push_static_event(mut self, ev: OrderflowEvent) -> Self {
        self.static_events.push(ev);
        self
    }

    pub fn build(self) -> UnifiedOrderflowFeed {
        let mut unified = UnifiedOrderflowFeed::from_feeds(self.feeds);
        for ev in self.static_events {
            unified.push_event(ev);
        }
        unified
    }
}

/// Unified 6-stream + replay orderflow multiplexer implementing `mev_contracts::OrderflowFeed`.
///
/// Enforces R-29 priority scheduling: every `HighPriority` child feed (`StateStream`, `MevShare`,
/// `Servo`) is polled in fair round-robin order strictly BEFORE any `BestEffortMempool` child feed
/// (`PublicMempool`, `MevBlocker`, `Claim`), guaranteeing public mempool bursts NEVER starve
/// high-priority streams!
pub struct UnifiedOrderflowFeed {
    subscribed: Vec<OrderflowStreamKind>,
    queue: VecDeque<OrderflowEvent>,
    children: Vec<ChildFeedEntry>,
    hp_cursor: usize,
    be_cursor: usize,
    stopped: Arc<AtomicBool>,
    stop_notify: Arc<Notify>,
    high_priority_emitted: AtomicU64,
    best_effort_emitted: AtomicU64,
    static_queue_emitted: AtomicU64,
}

impl UnifiedOrderflowFeed {
    /// Returns a builder for assembling any subset of live or replay feeds.
    pub fn builder() -> UnifiedOrderflowFeedBuilder {
        UnifiedOrderflowFeedBuilder::default()
    }

    /// Backwards-compatible empty feed declaring all 6 production streams.
    pub fn all_six_streams() -> Self {
        Self {
            subscribed: vec![
                OrderflowStreamKind::StateStream,
                OrderflowStreamKind::PublicMempool,
                OrderflowStreamKind::MevBlocker,
                OrderflowStreamKind::Servo,
                OrderflowStreamKind::MevShare,
                OrderflowStreamKind::Claim,
            ],
            queue: VecDeque::new(),
            children: Vec::new(),
            hp_cursor: 0,
            be_cursor: 0,
            stopped: Arc::new(AtomicBool::new(false)),
            stop_notify: Arc::new(Notify::new()),
            high_priority_emitted: AtomicU64::new(0),
            best_effort_emitted: AtomicU64::new(0),
            static_queue_emitted: AtomicU64::new(0),
        }
    }

    /// Backwards-compatible static event feed constructor.
    pub fn from_events(subscribed: Vec<OrderflowStreamKind>, events: Vec<OrderflowEvent>) -> Self {
        Self {
            subscribed,
            queue: events.into(),
            children: Vec::new(),
            hp_cursor: 0,
            be_cursor: 0,
            stopped: Arc::new(AtomicBool::new(false)),
            stop_notify: Arc::new(Notify::new()),
            high_priority_emitted: AtomicU64::new(0),
            best_effort_emitted: AtomicU64::new(0),
            static_queue_emitted: AtomicU64::new(0),
        }
    }

    /// Multiplexes any subset of live and/or replay [`OrderflowFeed`]s with R-29 priority scheduling.
    pub fn from_feeds(feeds: Vec<Box<dyn OrderflowFeed>>) -> Self {
        let mut sub_set = BTreeSet::new();
        let mut children = Vec::with_capacity(feeds.len());
        for feed in feeds {
            let streams = feed.subscribed_streams();
            let is_high_priority = streams
                .iter()
                .any(|s| s.hot_pool_tier() == HotPoolTier::HighPriority);
            for s in streams {
                sub_set.insert(s);
            }
            children.push(ChildFeedEntry {
                feed,
                is_high_priority,
                exhausted: false,
            });
        }
        Self {
            subscribed: sub_set.into_iter().collect(),
            queue: VecDeque::new(),
            children,
            hp_cursor: 0,
            be_cursor: 0,
            stopped: Arc::new(AtomicBool::new(false)),
            stop_notify: Arc::new(Notify::new()),
            high_priority_emitted: AtomicU64::new(0),
            best_effort_emitted: AtomicU64::new(0),
            static_queue_emitted: AtomicU64::new(0),
        }
    }

    /// Attaches an additional child feed to this multiplexer.
    pub fn add_feed(&mut self, feed: Box<dyn OrderflowFeed>) {
        let streams = feed.subscribed_streams();
        let is_high_priority = streams
            .iter()
            .any(|s| s.hot_pool_tier() == HotPoolTier::HighPriority);
        for s in streams {
            if !self.subscribed.contains(&s) {
                self.subscribed.push(s);
            }
        }
        self.children.push(ChildFeedEntry {
            feed,
            is_high_priority,
            exhausted: false,
        });
    }

    pub fn push_event(&mut self, event: OrderflowEvent) {
        self.queue.push_back(event);
    }

    pub fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::Acquire)
    }

    pub fn stop_handle(&self) -> OrderflowStopHandle {
        OrderflowStopHandle {
            stopped: Arc::clone(&self.stopped),
            stop_notify: Arc::clone(&self.stop_notify),
        }
    }

    pub fn metrics(&self) -> UnifiedOrderflowMetrics {
        UnifiedOrderflowMetrics {
            high_priority_emitted: self.high_priority_emitted.load(Ordering::Relaxed),
            best_effort_emitted: self.best_effort_emitted.load(Ordering::Relaxed),
            static_queue_emitted: self.static_queue_emitted.load(Ordering::Relaxed),
            active_child_feeds: self.children.iter().filter(|c| !c.exhausted).count(),
            stopped: self.is_stopped(),
        }
    }

    fn stop_all_children(&self) {
        for child in &self.children {
            child.feed.stop_ingress();
        }
    }
}

impl Drop for UnifiedOrderflowFeed {
    fn drop(&mut self) {
        self.stop_ingress();
    }
}

impl OrderflowFeed for UnifiedOrderflowFeed {
    fn subscribed_streams(&self) -> Vec<OrderflowStreamKind> {
        self.subscribed.clone()
    }

    fn next_event<'a>(
        &'a mut self,
        clock: &'a dyn RuntimeClock,
    ) -> BoxFuture<'a, Option<OrderflowEvent>> {
        Box::pin(async move {
            if self.stopped.load(Ordering::Acquire) {
                self.stop_all_children();
                return None;
            }
            if let Some(ev) = self.queue.pop_front() {
                self.static_queue_emitted.fetch_add(1, Ordering::Relaxed);
                if ev.tier == HotPoolTier::HighPriority {
                    self.high_priority_emitted.fetch_add(1, Ordering::Relaxed);
                } else {
                    self.best_effort_emitted.fetch_add(1, Ordering::Relaxed);
                }
                return Some(ev);
            }
            if self.children.is_empty() {
                return None;
            }

            // Build active child futures once and poll them inside a single `poll_fn` with strict
            // R-29 `HighPriority`-first scheduling and fair round-robin within each tier!
            let mut hp_entries: Vec<(usize, Option<BoxFuture<'_, Option<OrderflowEvent>>>)> =
                Vec::new();
            let mut be_entries: Vec<(usize, Option<BoxFuture<'_, Option<OrderflowEvent>>>)> =
                Vec::new();

            for (idx, child) in self.children.iter_mut().enumerate() {
                if child.exhausted {
                    continue;
                }
                let fut = child.feed.next_event(clock);
                if child.is_high_priority {
                    hp_entries.push((idx, Some(fut)));
                } else {
                    be_entries.push((idx, Some(fut)));
                }
            }

            if hp_entries.is_empty() && be_entries.is_empty() {
                return None;
            }

            let stopped = Arc::clone(&self.stopped);
            let stop_notify = Arc::clone(&self.stop_notify);
            let mut stop_fut = Box::pin(async move {
                stop_notify.notified().await;
            });
            let mut exhausted_indices: Vec<usize> = Vec::new();
            let hp_start = self.hp_cursor;
            let be_start = self.be_cursor;
            let mut next_hp_cursor = self.hp_cursor;
            let mut next_be_cursor = self.be_cursor;

            let result = std::future::poll_fn(|cx| {
                if stopped.load(Ordering::Acquire) {
                    return Poll::Ready(None);
                }
                let _ = stop_fut.as_mut().poll(cx);
                // Re-check after waiter registration to eliminate any wakeup race with `stop_ingress()`.
                if stopped.load(Ordering::Acquire) {
                    return Poll::Ready(None);
                }

                let mut any_pending = false;

                // R-29 Tier 1: Poll ALL HighPriority feeds FIRST in fair round-robin order!
                let hp_len = hp_entries.len();
                for step in 0..hp_len {
                    let pos = (hp_start + step) % hp_len;
                    let (child_idx, ref mut fut_opt) = hp_entries[pos];
                    let Some(fut) = fut_opt.as_mut() else {
                        continue;
                    };
                    match fut.as_mut().poll(cx) {
                        Poll::Ready(Some(ev)) => {
                            next_hp_cursor = (pos + 1) % hp_len;
                            return Poll::Ready(Some(ev));
                        }
                        Poll::Ready(None) => {
                            *fut_opt = None;
                            exhausted_indices.push(child_idx);
                        }
                        Poll::Pending => {
                            any_pending = true;
                        }
                    }
                }

                // R-29 Tier 2: Only when NO HighPriority feed had a ready event, poll BestEffort feeds!
                let be_len = be_entries.len();
                for step in 0..be_len {
                    let pos = (be_start + step) % be_len;
                    let (child_idx, ref mut fut_opt) = be_entries[pos];
                    let Some(fut) = fut_opt.as_mut() else {
                        continue;
                    };
                    match fut.as_mut().poll(cx) {
                        Poll::Ready(Some(ev)) => {
                            next_be_cursor = (pos + 1) % be_len;
                            return Poll::Ready(Some(ev));
                        }
                        Poll::Ready(None) => {
                            *fut_opt = None;
                            exhausted_indices.push(child_idx);
                        }
                        Poll::Pending => {
                            any_pending = true;
                        }
                    }
                }

                if !any_pending {
                    Poll::Ready(None)
                } else {
                    Poll::Pending
                }
            })
            .await;

            // Drop all borrowed futures BEFORE updating child metadata / calling stop_all_children.
            drop(hp_entries);
            drop(be_entries);

            self.hp_cursor = next_hp_cursor;
            self.be_cursor = next_be_cursor;
            for idx in exhausted_indices {
                if let Some(child) = self.children.get_mut(idx) {
                    child.exhausted = true;
                }
            }

            if self.stopped.load(Ordering::Acquire) {
                self.stop_all_children();
                return None;
            }

            if let Some(ref ev) = result {
                if ev.tier == HotPoolTier::HighPriority {
                    self.high_priority_emitted.fetch_add(1, Ordering::Relaxed);
                } else {
                    self.best_effort_emitted.fetch_add(1, Ordering::Relaxed);
                }
            }
            result
        })
    }

    fn stop_ingress(&self) {
        self.stopped.store(true, Ordering::Release);
        self.stop_all_children();
        self.stop_notify.notify_waiters();
    }
}
