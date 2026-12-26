//! Wave R2 State-Stream R2 overlay & `ArcSwap<BlockSnapshot>` coordination skeleton (`mev-core::r2_overlay`).

#![forbid(unsafe_code)]

use std::sync::Arc;

use mev_contracts::{BlockSnapshot, BlockSnapshotStore};

pub struct R2OverlayCoordinator {
    snapshots: Arc<BlockSnapshotStore>,
}

impl R2OverlayCoordinator {
    pub fn new(snapshots: Arc<BlockSnapshotStore>) -> Self {
        Self { snapshots }
    }

    pub fn current_snapshot(&self) -> Arc<BlockSnapshot> {
        self.snapshots.load()
    }

    pub fn publish_snapshot(&self, next: Arc<BlockSnapshot>) -> Arc<BlockSnapshot> {
        self.snapshots.publish(next)
    }
}
