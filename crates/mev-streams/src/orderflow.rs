//! Live-First 6-stream `OrderflowFeed` skeletons (`live | replay | accept`).
//!
//! Covers all 6 production streams (`StateStream`, `PublicMempool`, `MevBlocker`, `Servo`,
//! `MevShare`, `Claim`) with R-29 priority tiering and graceful `stop_ingress()`.

#![forbid(unsafe_code)]

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};

use mev_contracts::{
    BoxFuture, OrderflowEvent, OrderflowFeed, OrderflowStreamKind, RuntimeClock,
};

/// Unified 6-stream orderflow feed skeleton implementing `mev_contracts::OrderflowFeed`.
pub struct UnifiedOrderflowFeed {
    subscribed: Vec<OrderflowStreamKind>,
    queue: VecDeque<OrderflowEvent>,
    stopped: AtomicBool,
}

impl UnifiedOrderflowFeed {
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
            stopped: AtomicBool::new(false),
        }
    }

    pub fn from_events(subscribed: Vec<OrderflowStreamKind>, events: Vec<OrderflowEvent>) -> Self {
        Self {
            subscribed,
            queue: events.into(),
            stopped: AtomicBool::new(false),
        }
    }

    pub fn push_event(&mut self, event: OrderflowEvent) {
        self.queue.push_back(event);
    }

    pub fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::Acquire)
    }
}

impl OrderflowFeed for UnifiedOrderflowFeed {
    fn subscribed_streams(&self) -> Vec<OrderflowStreamKind> {
        self.subscribed.clone()
    }

    fn next_event<'a>(
        &'a mut self,
        _clock: &'a dyn RuntimeClock,
    ) -> BoxFuture<'a, Option<OrderflowEvent>> {
        Box::pin(async move {
            if self.stopped.load(Ordering::Acquire) {
                None
            } else {
                self.queue.pop_front()
            }
        })
    }

    fn stop_ingress(&self) {
        self.stopped.store(true, Ordering::Release);
    }
}
