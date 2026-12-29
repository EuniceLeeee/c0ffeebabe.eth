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
    MevBlockerOrderflowFeed, MevBlockerWsSendError, MevBlockerWsSender, DEFAULT_MEV_BLOCKER_WS_URL,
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
    pub state_stream_emitted: u64,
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

/// Strict 3-tier R-29 polling priority inside [`UnifiedOrderflowFeed`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum UnifiedPollTier {
    /// Tier 0: Builder PropAMM State-Streams (`OrderflowStreamKind::StateStream`).
    /// Polled FIRST on every tick — NEVER delayed behind `MevShare`, `Servo`, or mempool!
    StateStream = 0,
    /// Tier 1: Non-StateStream `HighPriority` streams (`MevShare`, `Servo`).
    /// Polled only when Tier 0 has no ready frame.
    HighPriorityNonStateStream = 1,
    /// Tier 2: `BestEffortMempool` streams (`PublicMempool`, `MevBlocker`, `Claim`).
    /// Polled only when both Tier 0 and Tier 1 are idle.
    BestEffort = 2,
}

fn classify_feed_poll_tier(streams: &[OrderflowStreamKind]) -> UnifiedPollTier {
    if streams.contains(&OrderflowStreamKind::StateStream) {
        UnifiedPollTier::StateStream
    } else if streams
        .iter()
        .any(|s| s.hot_pool_tier() == HotPoolTier::HighPriority)
    {
        UnifiedPollTier::HighPriorityNonStateStream
    } else {
        UnifiedPollTier::BestEffort
    }
}

struct ChildFeedEntry {
    feed: Box<dyn OrderflowFeed>,
    poll_tier: UnifiedPollTier,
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
/// Enforces strict 3-tier R-29 priority scheduling on every poll tick:
/// - **Tier 0**: `OrderflowStreamKind::StateStream` (polled FIRST every tick — NEVER delayed
///   behind `MevShare`, `Servo`, or mempool bursts!);
/// - **Tier 1**: `MevShare`, `Servo` (polled in fair round-robin only when Tier 0 has no ready frame);
/// - **Tier 2**: `PublicMempool`, `MevBlocker`, `Claim` (polled in fair round-robin only when both
///   Tier 0 and Tier 1 are idle).
pub struct UnifiedOrderflowFeed {
    subscribed: Vec<OrderflowStreamKind>,
    queue: VecDeque<OrderflowEvent>,
    children: Vec<ChildFeedEntry>,
    ss_cursor: usize,
    hp_cursor: usize,
    be_cursor: usize,
    stopped: Arc<AtomicBool>,
    stop_notify: Arc<Notify>,
    state_stream_emitted: AtomicU64,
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
            ss_cursor: 0,
            hp_cursor: 0,
            be_cursor: 0,
            stopped: Arc::new(AtomicBool::new(false)),
            stop_notify: Arc::new(Notify::new()),
            state_stream_emitted: AtomicU64::new(0),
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
            ss_cursor: 0,
            hp_cursor: 0,
            be_cursor: 0,
            stopped: Arc::new(AtomicBool::new(false)),
            stop_notify: Arc::new(Notify::new()),
            state_stream_emitted: AtomicU64::new(0),
            high_priority_emitted: AtomicU64::new(0),
            best_effort_emitted: AtomicU64::new(0),
            static_queue_emitted: AtomicU64::new(0),
        }
    }

    /// Multiplexes any subset of live and/or replay [`OrderflowFeed`]s with strict 3-tier R-29
    /// priority scheduling (`StateStream > MevShare/Servo > BestEffortMempool`).
    pub fn from_feeds(feeds: Vec<Box<dyn OrderflowFeed>>) -> Self {
        let mut sub_set = BTreeSet::new();
        let mut children = Vec::with_capacity(feeds.len());
        for feed in feeds {
            let streams = feed.subscribed_streams();
            let poll_tier = classify_feed_poll_tier(&streams);
            for s in streams {
                sub_set.insert(s);
            }
            children.push(ChildFeedEntry {
                feed,
                poll_tier,
                exhausted: false,
            });
        }
        Self {
            subscribed: sub_set.into_iter().collect(),
            queue: VecDeque::new(),
            children,
            ss_cursor: 0,
            hp_cursor: 0,
            be_cursor: 0,
            stopped: Arc::new(AtomicBool::new(false)),
            stop_notify: Arc::new(Notify::new()),
            state_stream_emitted: AtomicU64::new(0),
            high_priority_emitted: AtomicU64::new(0),
            best_effort_emitted: AtomicU64::new(0),
            static_queue_emitted: AtomicU64::new(0),
        }
    }

    /// Attaches an additional child feed to this multiplexer.
    pub fn add_feed(&mut self, feed: Box<dyn OrderflowFeed>) {
        let streams = feed.subscribed_streams();
        let poll_tier = classify_feed_poll_tier(&streams);
        for s in streams {
            if !self.subscribed.contains(&s) {
                self.subscribed.push(s);
            }
        }
        self.children.push(ChildFeedEntry {
            feed,
            poll_tier,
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
            state_stream_emitted: self.state_stream_emitted.load(Ordering::Relaxed),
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
                if ev.stream_kind == OrderflowStreamKind::StateStream {
                    self.state_stream_emitted.fetch_add(1, Ordering::Relaxed);
                }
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
            // 3-tier R-29 priority scheduling (`Tier 0 StateStream > Tier 1 MevShare/Servo >
            // Tier 2 BestEffortMempool`) and fair round-robin within each tier!
            let mut tier0_entries: Vec<(usize, Option<BoxFuture<'_, Option<OrderflowEvent>>>)> =
                Vec::new();
            let mut tier1_entries: Vec<(usize, Option<BoxFuture<'_, Option<OrderflowEvent>>>)> =
                Vec::new();
            let mut tier2_entries: Vec<(usize, Option<BoxFuture<'_, Option<OrderflowEvent>>>)> =
                Vec::new();

            for (idx, child) in self.children.iter_mut().enumerate() {
                if child.exhausted {
                    continue;
                }
                let fut = child.feed.next_event(clock);
                match child.poll_tier {
                    UnifiedPollTier::StateStream => tier0_entries.push((idx, Some(fut))),
                    UnifiedPollTier::HighPriorityNonStateStream => {
                        tier1_entries.push((idx, Some(fut)))
                    }
                    UnifiedPollTier::BestEffort => tier2_entries.push((idx, Some(fut))),
                }
            }

            if tier0_entries.is_empty() && tier1_entries.is_empty() && tier2_entries.is_empty() {
                return None;
            }

            let stopped = Arc::clone(&self.stopped);
            let stop_notify = Arc::clone(&self.stop_notify);
            let mut stop_fut = Box::pin(async move {
                stop_notify.notified().await;
            });
            let mut exhausted_indices: Vec<usize> = Vec::new();
            let ss_start = self.ss_cursor;
            let hp_start = self.hp_cursor;
            let be_start = self.be_cursor;
            let mut next_ss_cursor = self.ss_cursor;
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

                // R-29 Tier 0: Poll ALL StateStream feeds FIRST every tick — NEVER delayed behind
                // MevShare, Servo, or BestEffortMempool!
                let t0_len = tier0_entries.len();
                for step in 0..t0_len {
                    let pos = (ss_start + step) % t0_len;
                    let (child_idx, ref mut fut_opt) = tier0_entries[pos];
                    let Some(fut) = fut_opt.as_mut() else {
                        continue;
                    };
                    match fut.as_mut().poll(cx) {
                        Poll::Ready(Some(ev)) => {
                            next_ss_cursor = (pos + 1) % t0_len;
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

                // R-29 Tier 1: Only when NO Tier 0 StateStream feed had a ready frame, poll
                // MevShare / Servo feeds in fair round-robin order!
                let t1_len = tier1_entries.len();
                for step in 0..t1_len {
                    let pos = (hp_start + step) % t1_len;
                    let (child_idx, ref mut fut_opt) = tier1_entries[pos];
                    let Some(fut) = fut_opt.as_mut() else {
                        continue;
                    };
                    match fut.as_mut().poll(cx) {
                        Poll::Ready(Some(ev)) => {
                            next_hp_cursor = (pos + 1) % t1_len;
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

                // R-29 Tier 2: Only when BOTH Tier 0 and Tier 1 are idle, poll BestEffortMempool
                // feeds (`PublicMempool`, `MevBlocker`, `Claim`) in fair round-robin order!
                let t2_len = tier2_entries.len();
                for step in 0..t2_len {
                    let pos = (be_start + step) % t2_len;
                    let (child_idx, ref mut fut_opt) = tier2_entries[pos];
                    let Some(fut) = fut_opt.as_mut() else {
                        continue;
                    };
                    match fut.as_mut().poll(cx) {
                        Poll::Ready(Some(ev)) => {
                            next_be_cursor = (pos + 1) % t2_len;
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
            drop(tier0_entries);
            drop(tier1_entries);
            drop(tier2_entries);

            self.ss_cursor = next_ss_cursor;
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
                if ev.stream_kind == OrderflowStreamKind::StateStream {
                    self.state_stream_emitted.fetch_add(1, Ordering::Relaxed);
                }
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    use alloy_primitives::{Address, Bytes, B256};
    use mev_contracts::{OrderflowPayload, StreamFrameSnapshot, VirtualClock};
    use tokio::sync::mpsc;

    struct ChannelTestFeed {
        kind: OrderflowStreamKind,
        rx: mpsc::UnboundedReceiver<OrderflowEvent>,
        stopped: AtomicBool,
    }

    impl OrderflowFeed for ChannelTestFeed {
        fn subscribed_streams(&self) -> Vec<OrderflowStreamKind> {
            vec![self.kind]
        }

        fn next_event<'a>(
            &'a mut self,
            _clock: &'a dyn RuntimeClock,
        ) -> BoxFuture<'a, Option<OrderflowEvent>> {
            Box::pin(async move {
                if self.stopped.load(Ordering::Acquire) {
                    return None;
                }
                self.rx.recv().await
            })
        }

        fn stop_ingress(&self) {
            self.stopped.store(true, Ordering::Release);
        }
    }

    fn mk_ss_event(stream: &str, seq: u64, ts: u64) -> OrderflowEvent {
        OrderflowEvent {
            stream_kind: OrderflowStreamKind::StateStream,
            stream_name: stream.to_string(),
            tier: HotPoolTier::HighPriority,
            connection_epoch: 1,
            seq,
            target_block: Some(26_720_001),
            received_at_ms: ts,
            payload: OrderflowPayload::StateStream(Box::new(StreamFrameSnapshot {
                stream_name: stream.to_string(),
                ws_url: format!("wss://{stream}.local/ws"),
                connection_epoch: 1,
                seq,
                target_block: Some(26_720_001),
                target_slot: Some(1),
                fee_recipient: None,
                has_trusted_metadata: true,
                received_at_ms: ts as f64,
                earliest_expires_at_ms: (ts + 5_000) as f64,
                active_venue_count: 1,
                venues: Vec::new(),
                priced_addresses: Vec::new(),
                state_diff_addresses: Vec::new(),
                withdrawn_addresses: Vec::new(),
                conflicting_addresses: Vec::new(),
                merged_state_diff: BTreeMap::new(),
                state_diff_digest: format!("0x{:064x}", seq),
                slot_count: 1,
                venue_input_digests: None,
            })),
            cancel_token: Arc::new(AtomicBool::new(false)),
        }
    }

    fn mk_mev_share_event(seq: u64, ts: u64) -> OrderflowEvent {
        OrderflowEvent {
            stream_kind: OrderflowStreamKind::MevShare,
            stream_name: "mev-share".to_string(),
            tier: HotPoolTier::HighPriority,
            connection_epoch: 1,
            seq,
            target_block: Some(26_720_001),
            received_at_ms: ts,
            payload: OrderflowPayload::MevShare {
                hint_hash: B256::repeat_byte((seq & 0xff) as u8),
                logs_json: "[]".to_string(),
            },
            cancel_token: Arc::new(AtomicBool::new(false)),
        }
    }

    fn mk_servo_event(seq: u64, ts: u64) -> OrderflowEvent {
        OrderflowEvent {
            stream_kind: OrderflowStreamKind::Servo,
            stream_name: "servo".to_string(),
            tier: HotPoolTier::HighPriority,
            connection_epoch: 1,
            seq,
            target_block: Some(26_720_001),
            received_at_ms: ts,
            payload: OrderflowPayload::Servo {
                order_id: format!("servo-{seq}"),
                target_block: 26_720_001,
                raw_payload: "{}".to_string(),
            },
            cancel_token: Arc::new(AtomicBool::new(false)),
        }
    }

    fn mk_mempool_event(seq: u64, ts: u64) -> OrderflowEvent {
        OrderflowEvent {
            stream_kind: OrderflowStreamKind::PublicMempool,
            stream_name: "public-mempool".to_string(),
            tier: HotPoolTier::BestEffortMempool,
            connection_epoch: 1,
            seq,
            target_block: Some(26_720_001),
            received_at_ms: ts,
            payload: OrderflowPayload::PublicMempool {
                tx_hash: B256::repeat_byte((seq & 0xff) as u8),
                from: Address::repeat_byte(0x11),
                to: Some(Address::repeat_byte(0x22)),
                raw_tx: Bytes::from_static(&[0x02, 0xf8, 0x01]),
            },
            cancel_token: Arc::new(AtomicBool::new(false)),
        }
    }

    fn mk_claim_event(seq: u64, ts: u64) -> OrderflowEvent {
        OrderflowEvent {
            stream_kind: OrderflowStreamKind::Claim,
            stream_name: "claim".to_string(),
            tier: HotPoolTier::BestEffortMempool,
            connection_epoch: 1,
            seq,
            target_block: Some(26_720_001),
            received_at_ms: ts,
            payload: OrderflowPayload::Claim {
                claim_id: format!("claim-{seq}"),
                target_contract: Address::repeat_byte(0x33),
                target_block: 26_720_001,
            },
            cancel_token: Arc::new(AtomicBool::new(false)),
        }
    }

    #[tokio::test]
    async fn r29_three_tier_strict_priority_state_stream_beats_mev_share_servo_and_mempool_flood() {
        let clock = VirtualClock::new(1_798_500_000_000);
        let (mp_tx, mp_rx) = mpsc::unbounded_channel();
        let (cl_tx, cl_rx) = mpsc::unbounded_channel();
        let (ms_tx, ms_rx) = mpsc::unbounded_channel();
        let (sv_tx, sv_rx) = mpsc::unbounded_channel();
        let (ss_tx, ss_rx) = mpsc::unbounded_channel();

        // Pre-flood Tier 2 (PublicMempool + Claim) AND Tier 1 (MevShare + Servo) BEFORE Tier 0!
        for seq in 1..=20u64 {
            mp_tx.send(mk_mempool_event(seq, 1_798_500_000_000 + seq)).unwrap();
            cl_tx.send(mk_claim_event(seq, 1_798_500_000_000 + seq)).unwrap();
        }
        for seq in 1..=10u64 {
            ms_tx.send(mk_mev_share_event(seq, 1_798_500_000_000 + seq)).unwrap();
            sv_tx.send(mk_servo_event(seq, 1_798_500_000_000 + seq)).unwrap();
        }
        for seq in 1..=4u64 {
            ss_tx
                .send(mk_ss_event(
                    if seq % 2 == 1 { "bombora" } else { "titan-eu" },
                    seq,
                    1_798_500_000_000 + seq,
                ))
                .unwrap();
        }

        // Deliberately register Tier 2 FIRST, Tier 1 SECOND, and Tier 0 (StateStream) LAST!
        let mut unified = UnifiedOrderflowFeed::from_feeds(vec![
            Box::new(ChannelTestFeed {
                kind: OrderflowStreamKind::PublicMempool,
                rx: mp_rx,
                stopped: AtomicBool::new(false),
            }),
            Box::new(ChannelTestFeed {
                kind: OrderflowStreamKind::Claim,
                rx: cl_rx,
                stopped: AtomicBool::new(false),
            }),
            Box::new(ChannelTestFeed {
                kind: OrderflowStreamKind::MevShare,
                rx: ms_rx,
                stopped: AtomicBool::new(false),
            }),
            Box::new(ChannelTestFeed {
                kind: OrderflowStreamKind::Servo,
                rx: sv_rx,
                stopped: AtomicBool::new(false),
            }),
            Box::new(ChannelTestFeed {
                kind: OrderflowStreamKind::StateStream,
                rx: ss_rx,
                stopped: AtomicBool::new(false),
            }),
        ]);

        // 1. ALL 4 Tier 0 StateStream frames MUST come out FIRST — zero delay behind MevShare/Servo!
        for expected_seq in 1..=4u64 {
            let ev = unified.next_event(&clock).await.expect("tier 0 event");
            assert_eq!(
                ev.stream_kind,
                OrderflowStreamKind::StateStream,
                "R-29 Tier 0 violation: expected StateStream seq={expected_seq}, got {:?}",
                ev.stream_kind
            );
            assert_eq!(ev.seq, expected_seq);
        }

        // 2. While pulling Tier 1 (MevShare/Servo), inject a fresh StateStream frame mid-flood:
        //    it MUST immediately preempt ALL remaining MevShare/Servo and PublicMempool events!
        let t1_first = unified.next_event(&clock).await.expect("first tier 1 event");
        assert!(matches!(
            t1_first.stream_kind,
            OrderflowStreamKind::MevShare | OrderflowStreamKind::Servo
        ));

        ss_tx
            .send(mk_ss_event("bombora", 99, 1_798_500_000_999))
            .unwrap();
        let preempt = unified
            .next_event(&clock)
            .await
            .expect("preempting tier 0 event");
        assert_eq!(
            preempt.stream_kind,
            OrderflowStreamKind::StateStream,
            "R-29 Tier 0 preemption failed under active MevShare+Servo+Mempool flood!"
        );
        assert_eq!(preempt.seq, 99);

        // 3. Remaining 19 Tier 1 events (MevShare + Servo) MUST ALL drain strictly BEFORE ANY Tier 2 event!
        let mut t1_seen = 1usize;
        while t1_seen < 20 {
            let ev = unified.next_event(&clock).await.expect("tier 1 event");
            assert!(
                matches!(
                    ev.stream_kind,
                    OrderflowStreamKind::MevShare | OrderflowStreamKind::Servo
                ),
                "R-29 Tier 1 violation: Tier 2 ({:?}) preempted Tier 1 after {t1_seen} events!",
                ev.stream_kind
            );
            t1_seen += 1;
        }

        // 4. Only once Tier 0 and Tier 1 are completely idle may Tier 2 (PublicMempool/Claim) emit!
        let t2_first = unified.next_event(&clock).await.expect("tier 2 event");
        assert!(matches!(
            t2_first.stream_kind,
            OrderflowStreamKind::PublicMempool | OrderflowStreamKind::Claim
        ));

        let m = unified.metrics();
        assert_eq!(m.state_stream_emitted, 5);
        assert_eq!(m.high_priority_emitted, 25);
        assert_eq!(m.best_effort_emitted, 1);
    }
}
