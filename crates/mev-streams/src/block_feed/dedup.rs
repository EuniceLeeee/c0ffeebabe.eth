//! Canonical head deduplication & reorganization state machine shared across
//! concurrent Beacon SSE and Reth WS `newHeads` ingress tasks.
//!
//! Guarantees:
//! - Identical `(block_number, block_hash)` emitted by both Beacon SSE and WS `newHeads`
//!   produces `BlockEvent::NewHead` **exactly once** (first-arrival wins).
//! - Same-height replacement (`number == last.number && hash != last.hash`) immediately
//!   emits `BlockEvent::Reorg` with exact `old_head_hash` and `new_head`.
//! - Parent-hash discontinuity (`number > last.number && parent_hash != last.hash`)
//!   immediately emits `BlockEvent::Reorg` so `SearcherCore` invalidates stale execution
//!   epochs immediately (R-10).
//! - Stale lower-height delayed notifications never regress the canonical head.

#![forbid(unsafe_code)]

use std::collections::{HashSet, VecDeque};

use alloy_primitives::B256;
use mev_contracts::{BlockEvent, BlockFeedSource, BlockHeaderSummary};

const MAX_SEEN_HEADS: usize = 512;

/// Observable counters for canonical head deduplication and reorg detection.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HeadTrackerMetrics {
    pub new_heads_emitted: u64,
    pub reorgs_emitted: u64,
    pub duplicates_dropped: u64,
    pub stale_lower_dropped: u64,
    pub beacon_wins: u64,
    pub reth_ws_wins: u64,
}

/// Result of submitting a candidate head header into [`CanonicalHeadTracker`].
#[derive(Debug, Clone, PartialEq)]
pub enum HeadIngestDecision {
    /// Already seen `(number, hash)` — suppressed (first-arrival wins).
    Duplicate,
    /// Stale notification at a lower block height than current canonical tip — suppressed.
    StaleLowerHeight,
    /// Accepted canonical `NewHead` or `Reorg` event with monotonically incremented `execution_epoch`.
    Emit(BlockEvent),
}

/// Deterministic, lock-free-friendly (sub-microsecond under mutex) canonical head tracker.
#[derive(Debug, Default)]
pub struct CanonicalHeadTracker {
    canonical_head: Option<BlockHeaderSummary>,
    seen_ring: VecDeque<(u64, B256)>,
    seen_set: HashSet<(u64, B256)>,
    metrics: HeadTrackerMetrics,
}

impl CanonicalHeadTracker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn canonical_head(&self) -> Option<&BlockHeaderSummary> {
        self.canonical_head.as_ref()
    }

    pub fn metrics(&self) -> HeadTrackerMetrics {
        self.metrics.clone()
    }

    fn record_seen(&mut self, number: u64, hash: B256) {
        let key = (number, hash);
        if self.seen_set.insert(key) {
            self.seen_ring.push_back(key);
            while self.seen_ring.len() > MAX_SEEN_HEADS {
                if let Some(evicted) = self.seen_ring.pop_front() {
                    self.seen_set.remove(&evicted);
                }
            }
        }
    }

    fn record_source_win(&mut self, source: BlockFeedSource) {
        match source {
            BlockFeedSource::BeaconSse => {
                self.metrics.beacon_wins = self.metrics.beacon_wins.saturating_add(1);
            }
            BlockFeedSource::RethNewHeads => {
                self.metrics.reth_ws_wins = self.metrics.reth_ws_wins.saturating_add(1);
            }
            BlockFeedSource::ReplayDisk | BlockFeedSource::AcceptAnchor => {}
        }
    }

    /// Processes a newly observed header and decides whether to emit `NewHead`, `Reorg`, or suppress.
    ///
    /// `next_epoch` is invoked ONLY when an event will be emitted, ensuring `execution_epoch`
    /// never advances on dropped duplicates or stale lower-height notifications.
    pub fn ingest<F>(
        &mut self,
        header: BlockHeaderSummary,
        source: BlockFeedSource,
        received_at_ms: u64,
        next_epoch: F,
    ) -> HeadIngestDecision
    where
        F: FnOnce() -> u64,
    {
        let key = (header.number, header.hash);
        if self.seen_set.contains(&key) {
            self.metrics.duplicates_dropped = self.metrics.duplicates_dropped.saturating_add(1);
            return HeadIngestDecision::Duplicate;
        }

        let Some(prev) = self.canonical_head.clone() else {
            self.record_seen(header.number, header.hash);
            self.canonical_head = Some(header.clone());
            self.metrics.new_heads_emitted = self.metrics.new_heads_emitted.saturating_add(1);
            self.record_source_win(source);
            let execution_epoch = next_epoch();
            return HeadIngestDecision::Emit(BlockEvent::NewHead {
                header,
                source,
                execution_epoch,
                received_at_ms,
            });
        };

        if header.number < prev.number {
            self.metrics.stale_lower_dropped = self.metrics.stale_lower_dropped.saturating_add(1);
            return HeadIngestDecision::StaleLowerHeight;
        }

        // Same-height reorg: block_number == last_number && block_hash != last_hash
        if header.number == prev.number {
            self.record_seen(header.number, header.hash);
            self.canonical_head = Some(header.clone());
            self.metrics.reorgs_emitted = self.metrics.reorgs_emitted.saturating_add(1);
            self.record_source_win(source);
            let execution_epoch = next_epoch();
            return HeadIngestDecision::Emit(BlockEvent::Reorg {
                old_head_hash: prev.hash,
                new_head: header,
                source,
                execution_epoch,
                received_at_ms,
            });
        }

        // Higher block with parent-hash discontinuity: block_number > last_number && parent_hash != last_hash
        if header.parent_hash != prev.hash {
            self.record_seen(header.number, header.hash);
            self.canonical_head = Some(header.clone());
            self.metrics.reorgs_emitted = self.metrics.reorgs_emitted.saturating_add(1);
            self.record_source_win(source);
            let execution_epoch = next_epoch();
            return HeadIngestDecision::Emit(BlockEvent::Reorg {
                old_head_hash: prev.hash,
                new_head: header,
                source,
                execution_epoch,
                received_at_ms,
            });
        }

        // Canonical extension: header.number > prev.number && header.parent_hash == prev.hash
        self.record_seen(header.number, header.hash);
        self.canonical_head = Some(header.clone());
        self.metrics.new_heads_emitted = self.metrics.new_heads_emitted.saturating_add(1);
        self.record_source_win(source);
        let execution_epoch = next_epoch();
        HeadIngestDecision::Emit(BlockEvent::NewHead {
            header,
            source,
            execution_epoch,
            received_at_ms,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_hdr(number: u64, hash_byte: u8, parent_byte: u8) -> BlockHeaderSummary {
        BlockHeaderSummary {
            number,
            hash: B256::repeat_byte(hash_byte),
            parent_hash: B256::repeat_byte(parent_byte),
            timestamp_sec: 1_798_000_000 + number * 12,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 15_000_000,
            slot: Some(11_000_000 + number),
        }
    }

    #[test]
    fn dedup_first_arrival_wins_and_reorgs_fire_immediately() {
        use std::sync::atomic::{AtomicU64, Ordering};

        let mut tracker = CanonicalHeadTracker::new();
        let epoch = AtomicU64::new(0);
        let next = || epoch.fetch_add(1, Ordering::AcqRel) + 1;

        let h100 = mk_hdr(100, 0xaa, 0x99);
        let d1 = tracker.ingest(h100.clone(), BlockFeedSource::BeaconSse, 1000, next);
        assert!(matches!(
            d1,
            HeadIngestDecision::Emit(BlockEvent::NewHead {
                source: BlockFeedSource::BeaconSse,
                execution_epoch: 1,
                ..
            })
        ));

        // Identical block from WS `newHeads` is suppressed without advancing epoch.
        let d2 = tracker.ingest(h100.clone(), BlockFeedSource::RethNewHeads, 1005, next);
        assert_eq!(d2, HeadIngestDecision::Duplicate);
        assert_eq!(epoch.load(Ordering::Acquire), 1);

        // Same-height reorg (Hash-A -> Hash-B) immediately emits Reorg.
        let h100_reorg = mk_hdr(100, 0xbb, 0x99);
        let d3 = tracker.ingest(
            h100_reorg.clone(),
            BlockFeedSource::RethNewHeads,
            1010,
            next,
        );
        assert!(matches!(
            d3,
            HeadIngestDecision::Emit(BlockEvent::Reorg {
                old_head_hash,
                execution_epoch: 2,
                ..
            }) if old_head_hash == B256::repeat_byte(0xaa)
        ));

        // Parent-hash discontinuity on height 101 (parent 0xcc != 0xbb) immediately emits Reorg.
        let h101_fork = mk_hdr(101, 0xdd, 0xcc);
        let d4 = tracker.ingest(h101_fork, BlockFeedSource::BeaconSse, 1020, next);
        assert!(matches!(
            d4,
            HeadIngestDecision::Emit(BlockEvent::Reorg {
                old_head_hash,
                execution_epoch: 3,
                ..
            }) if old_head_hash == B256::repeat_byte(0xbb)
        ));

        // Canonical extension on height 102 (parent 0xdd == last) emits NewHead.
        let h102 = mk_hdr(102, 0xee, 0xdd);
        let d5 = tracker.ingest(h102, BlockFeedSource::RethNewHeads, 1030, next);
        assert!(matches!(
            d5,
            HeadIngestDecision::Emit(BlockEvent::NewHead {
                execution_epoch: 4,
                ..
            })
        ));

        // Delayed older block 99 does not regress tip.
        let h99 = mk_hdr(99, 0x88, 0x77);
        let d6 = tracker.ingest(h99, BlockFeedSource::BeaconSse, 1040, next);
        assert_eq!(d6, HeadIngestDecision::StaleLowerHeight);
        assert_eq!(epoch.load(Ordering::Acquire), 4);

        let m = tracker.metrics();
        assert_eq!(m.new_heads_emitted, 2);
        assert_eq!(m.reorgs_emitted, 2);
        assert_eq!(m.duplicates_dropped, 1);
        assert_eq!(m.stale_lower_dropped, 1);
        assert_eq!(m.beacon_wins, 2);
        assert_eq!(m.reth_ws_wins, 2);
    }
}
