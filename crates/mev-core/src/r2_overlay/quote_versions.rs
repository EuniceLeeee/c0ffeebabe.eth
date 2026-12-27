//! Stage 2B.3 — Authoritative Quote-Version Tracker & Guarded Bucket B `OverlayStore`
//! (R-07, R-08, R-09, R-14).
//!
//! Enforces:
//! - Monotonic `venue_quote_version` and `shared_state_versions` per stream:
//!   * Same-content keepalive renews TTL **WITHOUT** incrementing version;
//!   * Actual quote content change increments version monotonically;
//!   * Unrelated venue update **NEVER** invalidates pinned wave dependencies (R-08);
//!   * Withdrawal immediately invalidates, and subsequent re-quote creates a fresh strictly
//!     higher version (NEVER resurrects an old bundle — R-09);
//!   * Disconnect/reconnect clears active state and invalidates prior `connection_epoch`;
//!   * Previously untouched shared-state dependency contracts use the `0`-sentinel version so
//!     first-write mutations are never missed (R-07);
//!   * `validate_quote_dependencies()` runs read-only in `< 1 µs` (zero hashing, zero alloc).
//! - Guarded Bucket B `OverlayStore` publication (`publish_overlay_guarded` — R-14) checking
//!   `witness_epoch` + `cancel_flag` + `execution_epoch` + live connection/withdrawal inside the
//!   critical section, plus read-side secondary validation (`read_fresh_overlay_validated`) for
//!   Public Mempool / MEV-Blocker consumers.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock, RwLockReadGuard, RwLockWriteGuard};

use alloy_primitives::{keccak256, Address, B256};
use mev_contracts::{
    pin_venues_for_wave, FrameEdgeOwnership, QuoteDependencyCheckRequest,
    QuoteDependencyCheckResult, RuntimeClock, StreamFrameSnapshot, StreamKeepaliveEvent,
};
use mev_revm::exec_facts::{
    parse_address_strict, parse_b256_strict, CanonicalStateDiff, KeepaliveApplyResult,
    KeepaliveRejectReason, NativePropAmmOverlayStore, OverlayFreshnessQuery, PropAmmKeepaliveEvent,
    PropAmmPublishInput, PropAmmPublishedOverlay, PublishOverlayOutcome, StateDiffAccountOverride,
    WitnessCacheEpochToken,
};

/// Sentinel shared-state version for dependency contracts untouched at quote-capture time (R-07).
pub const UNTOUCHED_SHARED_STATE_VERSION_SENTINEL: u64 = 0;

/// Bounded per-stream ring capacity for pre-parsed `Arc<CanonicalStateDiff>` snapshots cached
/// during `apply_snapshot` (eliminates redundant hex-parsing inside `r2_ms` / `evaluator.rs`).
const CACHED_STATE_DIFF_RING_CAP: usize = 4;

#[inline]
fn read_unpoisoned<T>(rw: &RwLock<T>) -> RwLockReadGuard<'_, T> {
    rw.read().unwrap_or_else(|p| p.into_inner())
}

#[inline]
fn write_unpoisoned<T>(rw: &RwLock<T>) -> RwLockWriteGuard<'_, T> {
    rw.write().unwrap_or_else(|p| p.into_inner())
}

#[inline]
fn normalize_stream_key(stream_name: &str) -> String {
    stream_name.trim().to_ascii_lowercase()
}

/// Computes a deterministic canonical digest over a single contract's sorted `(slot, value)` map.
pub fn compute_contract_slots_digest_b256(slots: &BTreeMap<B256, B256>) -> B256 {
    let mut buf = Vec::with_capacity(slots.len() * 64);
    for (slot, val) in slots {
        buf.extend_from_slice(slot.as_slice());
        buf.extend_from_slice(val.as_slice());
    }
    keccak256(&buf)
}

/// Active maker/venue quote state tracked by [`QuoteVersionTracker`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveVenueVersion {
    pub version: u64,
    pub input_digest_hash: B256,
    pub expires_at_ms: u64,
    pub has_trusted_meta: bool,
}

/// Active shared-state contract version tracked by [`QuoteVersionTracker`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveSharedContractVersion {
    pub version: u64,
    pub slots_digest: B256,
}

/// Exact per-wave dependency pin union `(pinned_venue_versions, shared_state_versions)` (R-07 / R-08).
///
/// Any contract address in `shared_state_versions` with value `0` (`UNTOUCHED_SHARED_STATE_VERSION_SENTINEL`)
/// means the contract was NOT mutated in `merged_state_diff` when the wave was priced; if a later frame
/// writes to that contract (version `>= 1`), validation rejects immediately!
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct QuoteDependencySet {
    pub pinned_venue_versions: BTreeMap<String, u64>,
    pub shared_state_versions: BTreeMap<Address, u64>,
}

impl QuoteDependencySet {
    /// Unions dependencies across packed `0x16` multi-cycle routes from the same frame.
    /// Fails closed on any conflicting version pin for the same venue or shared contract.
    pub fn merge_from(&mut self, other: &Self) -> Result<(), String> {
        for (vk, &ver) in &other.pinned_venue_versions {
            if let Some(&prev) = self.pinned_venue_versions.get(vk) {
                if prev != ver {
                    return Err(format!(
                        "conflicting venue version pin for {vk}: {prev} vs {ver}"
                    ));
                }
            }
            self.pinned_venue_versions.insert(vk.clone(), ver);
        }
        for (&addr, &ver) in &other.shared_state_versions {
            if let Some(&prev) = self.shared_state_versions.get(&addr) {
                if prev != ver {
                    return Err(format!(
                        "conflicting shared state version pin for {addr:#x}: {prev} vs {ver}"
                    ));
                }
            }
            self.shared_state_versions.insert(addr, ver);
        }
        Ok(())
    }
}

/// Read-only dependency validation query executed in `< 1 µs` before signing/sending a wave.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuoteDependencyValidationRequest {
    pub connection_epoch: u64,
    pub execution_epoch: Option<u64>,
    pub head_hash: Option<B256>,
    pub graph_generation: Option<u64>,
    pub target_block: Option<u64>,
    pub target_slot: Option<u64>,
    pub deadline_ms: Option<u64>,
    pub quote_expiry_ms: Option<u64>,
    pub require_trusted_metadata: bool,
    pub deps: QuoteDependencySet,
}

/// Exact fail-closed invalidation reason returned by [`QuoteVersionTracker::validate_quote_dependencies`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuoteDependencyInvalidReason {
    StreamDisconnected,
    StaleConnectionEpoch,
    StaleExecutionEpoch,
    StaleHeadHash,
    StaleGraphGeneration,
    StaleTargetBlock,
    StaleTargetSlot,
    DeadlineExpired,
    QuoteExpired,
    VenueWithdrawn,
    VenueVersionChanged,
    UntrustedMetadata,
    SharedStateFirstWriteMutation,
    SharedStateWithdrawn,
    SharedStateVersionChanged,
}

impl QuoteDependencyInvalidReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::StreamDisconnected => "stream_disconnected",
            Self::StaleConnectionEpoch => "stale_connection_epoch",
            Self::StaleExecutionEpoch => "stale_execution_epoch",
            Self::StaleHeadHash => "stale_head_hash",
            Self::StaleGraphGeneration => "stale_graph_generation",
            Self::StaleTargetBlock => "stale_target_block",
            Self::StaleTargetSlot => "stale_target_slot",
            Self::DeadlineExpired => "deadline_expired",
            Self::QuoteExpired => "quote_expired",
            Self::VenueWithdrawn => "venue_withdrawn",
            Self::VenueVersionChanged => "venue_version_changed",
            Self::UntrustedMetadata => "untrusted_metadata",
            Self::SharedStateFirstWriteMutation => "shared_state_first_write_mutation",
            Self::SharedStateWithdrawn => "shared_state_withdrawn",
            Self::SharedStateVersionChanged => "shared_state_version_changed",
        }
    }
}

/// Explicit rejection reason returned by [`QuoteVersionTracker::apply_snapshot`] (`P0-11`).
///
/// Connection status and `connection_epoch` may ONLY be mutated by [`QuoteVersionTracker::on_connect`]
/// and [`QuoteVersionTracker::on_disconnect`]; late or disconnected frames are strictly rejected
/// without mutating tracker state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuoteSnapshotRejectReason {
    StreamDisconnected,
    StaleConnectionEpoch {
        expected_epoch: u64,
        snapshot_epoch: u64,
    },
    StaleSnapshotSeq {
        last_seq: u64,
        snapshot_seq: u64,
    },
}

/// Authoritative block execution context held inside [`GuardedOverlayStore`] and inherited
/// atomically by every newly created [`QuoteVersionTracker`] (`P0-11`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AuthoritativeExecutionContext {
    pub execution_epoch: u64,
    pub head_hash: Option<B256>,
    pub graph_generation: Option<u64>,
}

/// Pure-Rust authoritative per-stream quote-version & shared-state version tracker (R-07/R-08/R-09, `P0-11`, `D6`).
///
/// Active venue and shared-state tables are kept in compact sorted contiguous `Vec` slices so
/// read-only `validate_quote_dependencies()` runs with zero hashing, zero pointer-chasing,
/// and zero allocations in well under `< 1 µs` even in unoptimized debug builds.
#[derive(Debug, Clone, Default)]
pub struct QuoteVersionTracker {
    connected: bool,
    connection_epoch: u64,
    last_applied_seq: Option<u64>,
    execution_epoch: Option<u64>,
    head_hash: Option<B256>,
    graph_generation: Option<u64>,
    target_block: Option<u64>,
    target_slot: Option<u64>,
    venue_high_water: HashMap<String, u64>,
    active_venues: Vec<(String, ActiveVenueVersion)>,
    shared_high_water: HashMap<Address, u64>,
    active_shared: Vec<(Address, ActiveSharedContractVersion)>,
    /// Bounded recent `(connection_epoch, seq, Arc<CanonicalStateDiff>)` ring parsed ONCE during
    /// `apply_snapshot` so hot R2/evaluator readers retrieve the exact parsed diff in ~10 ns.
    cached_state_diffs: VecDeque<(u64, u64, Arc<CanonicalStateDiff>)>,
}

impl QuoteVersionTracker {
    pub fn new() -> Self {
        Self::default()
    }

    #[inline]
    fn find_venue(&self, venue_key: &str) -> Option<&ActiveVenueVersion> {
        let slice = self.active_venues.as_slice();
        if slice.len() <= 16 {
            for (k, v) in slice {
                if k == venue_key {
                    return Some(v);
                }
            }
            None
        } else {
            slice
                .binary_search_by(|(k, _)| k.as_str().cmp(venue_key))
                .ok()
                .map(|i| &slice[i].1)
        }
    }

    #[inline]
    fn find_venue_mut(&mut self, venue_key: &str) -> Option<&mut ActiveVenueVersion> {
        if self.active_venues.len() <= 16 {
            for (k, v) in &mut self.active_venues {
                if k == venue_key {
                    return Some(v);
                }
            }
            None
        } else {
            let idx = self
                .active_venues
                .binary_search_by(|(k, _)| k.as_str().cmp(venue_key))
                .ok()?;
            Some(&mut self.active_venues[idx].1)
        }
    }

    #[inline]
    fn find_shared(&self, contract: Address) -> Option<&ActiveSharedContractVersion> {
        let slice = self.active_shared.as_slice();
        if slice.len() <= 16 {
            for (a, v) in slice {
                if *a == contract {
                    return Some(v);
                }
            }
            None
        } else {
            slice
                .binary_search_by_key(&contract, |(a, _)| *a)
                .ok()
                .map(|i| &slice[i].1)
        }
    }

    pub fn is_connected(&self) -> bool {
        self.connected
    }

    pub fn connection_epoch(&self) -> u64 {
        self.connection_epoch
    }

    pub fn last_applied_seq(&self) -> Option<u64> {
        self.last_applied_seq
    }

    pub fn execution_epoch(&self) -> Option<u64> {
        self.execution_epoch
    }

    pub fn head_hash(&self) -> Option<B256> {
        self.head_hash
    }

    pub fn graph_generation(&self) -> Option<u64> {
        self.graph_generation
    }

    /// Marks stream connected on a new `connection_epoch`, clearing active quotes while
    /// preserving monotonic high-water marks so re-quotes never resurrect prior versions.
    ///
    /// ONLY `on_connect` and `on_disconnect` may mutate `connected` and `connection_epoch` (`P0-11`).
    pub fn on_connect(&mut self, connection_epoch: u64) {
        self.connected = true;
        self.connection_epoch = connection_epoch;
        self.last_applied_seq = None;
        self.active_venues.clear();
        self.active_shared.clear();
        self.cached_state_diffs.clear();
        self.target_block = None;
        self.target_slot = None;
    }

    /// Marks stream disconnected, immediately invalidating all active venues/shared state
    /// and advancing `connection_epoch` so prior-epoch bundles fail closed immediately (R-09, `P0-11`).
    ///
    /// ONLY `on_connect` and `on_disconnect` may mutate `connected` and `connection_epoch`.
    pub fn on_disconnect(&mut self, new_connection_epoch: u64) {
        self.connected = false;
        self.connection_epoch = new_connection_epoch.max(self.connection_epoch.saturating_add(1));
        self.last_applied_seq = None;
        self.active_venues.clear();
        self.active_shared.clear();
        self.cached_state_diffs.clear();
        self.target_block = None;
        self.target_slot = None;
    }

    /// Binds the tracker to the currently committed block execution context.
    pub fn set_execution_context(
        &mut self,
        head_hash: B256,
        graph_generation: u64,
        execution_epoch: u64,
    ) {
        self.head_hash = Some(head_hash);
        self.graph_generation = Some(graph_generation);
        self.execution_epoch = Some(execution_epoch);
    }

    /// Invalidates the execution context on `on_new_head` / reorg before the next commit.
    pub fn clear_execution_context(&mut self, new_execution_epoch: u64) {
        self.head_hash = None;
        self.graph_generation = None;
        self.execution_epoch = Some(new_execution_epoch);
        self.active_venues.clear();
        self.active_shared.clear();
        self.cached_state_diffs.clear();
        self.target_block = None;
        self.target_slot = None;
    }

    /// Applies an authoritative State-Stream frame snapshot (`P0-11`):
    /// - Strictly rejects (`Err`) if `!self.connected` or `snapshot.connection_epoch != self.connection_epoch`
    ///   (NEVER resurrects a disconnected or newer-epoch tracker with a late stale frame!);
    /// - Strictly rejects (`Err`) stale/duplicate monotonic `seq` (`snapshot.seq <= last_applied_seq`)
    ///   within the same `connection_epoch`;
    /// - Identical venue content preserves version & renews TTL;
    /// - New, changed, or re-quoted (post-withdrawal) venue bumps `venue_high_water` monotonically;
    /// - Absent previously-active venue is immediately withdrawn;
    /// - Shared-state contracts track per-contract slot digest versions monotonically.
    pub fn apply_snapshot(
        &mut self,
        snapshot: &StreamFrameSnapshot,
    ) -> Result<(), QuoteSnapshotRejectReason> {
        if !self.connected {
            return Err(QuoteSnapshotRejectReason::StreamDisconnected);
        }
        if snapshot.connection_epoch != self.connection_epoch {
            return Err(QuoteSnapshotRejectReason::StaleConnectionEpoch {
                expected_epoch: self.connection_epoch,
                snapshot_epoch: snapshot.connection_epoch,
            });
        }
        if let Some(last_seq) = self.last_applied_seq {
            if snapshot.seq <= last_seq {
                return Err(QuoteSnapshotRejectReason::StaleSnapshotSeq {
                    last_seq,
                    snapshot_seq: snapshot.seq,
                });
            }
        }
        self.last_applied_seq = Some(snapshot.seq);
        self.target_block = snapshot.target_block;
        self.target_slot = snapshot.target_slot;

        let mut next_active_map: BTreeMap<String, ActiveVenueVersion> = BTreeMap::new();
        for v in &snapshot.venues {
            let digest_hash = keccak256(v.input_digest.as_bytes());
            let expires_at_ms = f64_ms_to_u64(v.expires_at_ms);
            let version = match self.find_venue(&v.venue_key) {
                Some(prev) if prev.input_digest_hash == digest_hash => prev.version,
                _ => {
                    let hw = self
                        .venue_high_water
                        .entry(v.venue_key.clone())
                        .or_insert(0);
                    *hw = hw.saturating_add(1);
                    *hw
                }
            };
            next_active_map.insert(
                v.venue_key.clone(),
                ActiveVenueVersion {
                    version,
                    input_digest_hash: digest_hash,
                    expires_at_ms,
                    has_trusted_meta: snapshot.has_trusted_metadata,
                },
            );
        }
        self.active_venues = next_active_map.into_iter().collect();

        let mut next_shared_map: BTreeMap<Address, ActiveSharedContractVersion> = BTreeMap::new();
        let mut parsed_accounts: BTreeMap<Address, StateDiffAccountOverride> = BTreeMap::new();
        for (addr_str, raw_slots) in &snapshot.merged_state_diff {
            let Some(addr) = parse_address_strict(addr_str) else {
                continue;
            };
            let mut acct = StateDiffAccountOverride::default();
            for (sk, sv) in raw_slots {
                if let (Some(k), Some(v)) = (parse_b256_strict(sk), parse_b256_strict(sv)) {
                    acct.slots.insert(k, v);
                }
            }
            if !acct.slots.is_empty() {
                let slots_digest = compute_contract_slots_digest_b256(&acct.slots);
                let version = match self.find_shared(addr) {
                    Some(prev) if prev.slots_digest == slots_digest => prev.version,
                    _ => {
                        let hw = self.shared_high_water.entry(addr).or_insert(0);
                        *hw = hw.saturating_add(1);
                        *hw
                    }
                };
                next_shared_map.insert(
                    addr,
                    ActiveSharedContractVersion {
                        version,
                        slots_digest,
                    },
                );
            }
            parsed_accounts.insert(addr, acct);
        }
        self.active_shared = next_shared_map.into_iter().collect();
        while self.cached_state_diffs.len() >= CACHED_STATE_DIFF_RING_CAP {
            self.cached_state_diffs.pop_front();
        }
        self.cached_state_diffs.push_back((
            snapshot.connection_epoch,
            snapshot.seq,
            Arc::new(CanonicalStateDiff {
                accounts: parsed_accounts,
            }),
        ));
        Ok(())
    }

    /// Returns the pre-parsed `Arc<CanonicalStateDiff>` cached during [`Self::apply_snapshot`]
    /// for `(connection_epoch, seq)` in O(1) (~10 ns, zero hex parsing).
    #[inline]
    pub fn cached_state_diff(
        &self,
        connection_epoch: u64,
        seq: u64,
    ) -> Option<Arc<CanonicalStateDiff>> {
        for (ep, s, diff) in self.cached_state_diffs.iter().rev() {
            if *ep == connection_epoch && *s == seq {
                return Some(Arc::clone(diff));
            }
        }
        None
    }

    /// Applies a same-content keepalive: renews TTL (`expires_at_ms`) **WITHOUT** incrementing
    /// `venue_quote_version` (R-09). Returns `true` iff at least one venue TTL was renewed.
    pub fn apply_keepalive(&mut self, ev: &StreamKeepaliveEvent) -> bool {
        if !self.connected || self.connection_epoch != ev.connection_epoch {
            return false;
        }
        if let (Some(ctb), Some(etb)) = (self.target_block, ev.target_block) {
            if ctb != etb {
                return false;
            }
        }
        if let (Some(cts), Some(ets)) = (self.target_slot, ev.target_slot) {
            if cts != ets {
                return false;
            }
        }
        let digest_map: HashMap<&str, &str> = ev
            .venue_input_digests
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        let mut renewed_any = false;
        for (vk, exp) in &ev.venue_expires_at_ms {
            if let Some(cur) = self.find_venue_mut(vk) {
                if let Some(&d) = digest_map.get(vk.as_str()) {
                    if keccak256(d.as_bytes()) == cur.input_digest_hash {
                        cur.expires_at_ms = f64_ms_to_u64(*exp);
                        renewed_any = true;
                    }
                }
            }
        }
        renewed_any
    }

    /// Immediately withdraws a single venue; any subsequent re-quote gets a strictly higher version.
    pub fn withdraw_venue(&mut self, venue_key: &str) -> bool {
        let before = self.active_venues.len();
        self.active_venues.retain(|(k, _)| k != venue_key);
        self.active_venues.len() < before
    }

    /// Immediately withdraws a shared-state contract override.
    pub fn withdraw_shared_contract(&mut self, contract: Address) -> bool {
        let before = self.active_shared.len();
        self.active_shared.retain(|(a, _)| *a != contract);
        self.active_shared.len() < before
    }

    #[inline]
    pub fn venue_version(&self, venue_key: &str) -> Option<u64> {
        self.find_venue(venue_key).map(|v| v.version)
    }

    #[inline]
    pub fn venue_expires_at_ms(&self, venue_key: &str) -> Option<u64> {
        self.find_venue(venue_key).map(|v| v.expires_at_ms)
    }

    /// Returns the active shared-state version for `contract` when present.
    #[inline]
    pub fn shared_state_version(&self, contract: Address) -> Option<u64> {
        self.find_shared(contract).map(|v| v.version)
    }

    /// Returns the active shared-state version for `contract`, or `0` (`UNTOUCHED_SHARED_STATE_VERSION_SENTINEL`)
    /// if the contract has no active state-diff override (R-07).
    #[inline]
    pub fn shared_state_version_or_sentinel(&self, contract: Address) -> u64 {
        self.find_shared(contract)
            .map_or(UNTOUCHED_SHARED_STATE_VERSION_SENTINEL, |v| v.version)
    }

    #[inline]
    pub fn active_venue_versions_map(&self) -> BTreeMap<String, u64> {
        self.active_venues
            .iter()
            .map(|(k, v)| (k.clone(), v.version))
            .collect()
    }

    #[inline]
    pub fn active_shared_versions_map(&self) -> BTreeMap<Address, u64> {
        self.active_shared
            .iter()
            .map(|&(a, ref v)| (a, v.version))
            .collect()
    }

    /// Captures exact `(pinned_venue_versions, shared_state_versions)` strictly for the edges
    /// actually used by the winning wave (R-08), stamping `0`-sentinel on every untouched
    /// dependency contract in `used_dependency_addresses` (R-07).
    pub fn snapshot_dependencies_for_wave(
        &self,
        winning_edge_ids: &[String],
        ownership: &FrameEdgeOwnership,
        snapshot: &StreamFrameSnapshot,
        used_dependency_addresses: &BTreeSet<Address>,
    ) -> Option<QuoteDependencySet> {
        let (pinned_keys, _) = pin_venues_for_wave(winning_edge_ids, ownership, snapshot);
        self.snapshot_dependencies_for_keys(&pinned_keys, used_dependency_addresses)
    }

    /// Captures exact dependencies for an explicit set of venue keys and shared dependency addresses
    /// (with `0`-sentinel for previously untouched contracts — R-07).
    pub fn snapshot_dependencies_for_keys(
        &self,
        pinned_venue_keys: &BTreeSet<String>,
        used_dependency_addresses: &BTreeSet<Address>,
    ) -> Option<QuoteDependencySet> {
        let mut deps = QuoteDependencySet::default();
        for vk in pinned_venue_keys {
            let cur = self.find_venue(vk)?;
            deps.pinned_venue_versions.insert(vk.clone(), cur.version);
        }
        for &addr in used_dependency_addresses {
            let ver = self.shared_state_version_or_sentinel(addr);
            deps.shared_state_versions.insert(addr, ver);
        }
        Some(deps)
    }

    /// Lightweight read-only O(|pinned| + |shared|) quote dependency validator (`< 1 µs`,
    /// zero hashing, zero heap allocation on happy path).
    pub fn validate_quote_dependencies(
        &self,
        req: &QuoteDependencyValidationRequest,
        now_ms: u64,
    ) -> Result<(), QuoteDependencyInvalidReason> {
        if !self.connected {
            return Err(QuoteDependencyInvalidReason::StreamDisconnected);
        }
        if self.connection_epoch != req.connection_epoch {
            return Err(QuoteDependencyInvalidReason::StaleConnectionEpoch);
        }
        if let Some(expected_exec_epoch) = req.execution_epoch {
            if self.execution_epoch != Some(expected_exec_epoch) {
                return Err(QuoteDependencyInvalidReason::StaleExecutionEpoch);
            }
        }
        if let Some(expected_hash) = req.head_hash {
            if self.head_hash != Some(expected_hash) {
                return Err(QuoteDependencyInvalidReason::StaleHeadHash);
            }
        }
        if let Some(expected_gen) = req.graph_generation {
            if self.graph_generation != Some(expected_gen) {
                return Err(QuoteDependencyInvalidReason::StaleGraphGeneration);
            }
        }
        if let (Some(ctb), Some(rtb)) = (self.target_block, req.target_block) {
            if ctb != rtb {
                return Err(QuoteDependencyInvalidReason::StaleTargetBlock);
            }
        }
        if let (Some(cts), Some(rts)) = (self.target_slot, req.target_slot) {
            if cts != rts {
                return Err(QuoteDependencyInvalidReason::StaleTargetSlot);
            }
        }
        if let Some(dl) = req.deadline_ms {
            if now_ms >= dl {
                return Err(QuoteDependencyInvalidReason::DeadlineExpired);
            }
        }
        if let Some(qe) = req.quote_expiry_ms {
            if now_ms >= qe {
                return Err(QuoteDependencyInvalidReason::QuoteExpired);
            }
        }
        for (vk, &expected_ver) in &req.deps.pinned_venue_versions {
            let Some(cur) = self.find_venue(vk) else {
                return Err(QuoteDependencyInvalidReason::VenueWithdrawn);
            };
            if cur.version != expected_ver {
                return Err(QuoteDependencyInvalidReason::VenueVersionChanged);
            }
            if now_ms >= cur.expires_at_ms {
                return Err(QuoteDependencyInvalidReason::QuoteExpired);
            }
            if req.require_trusted_metadata && !cur.has_trusted_meta {
                return Err(QuoteDependencyInvalidReason::UntrustedMetadata);
            }
        }
        for (&addr, &expected_ver) in &req.deps.shared_state_versions {
            if expected_ver == UNTOUCHED_SHARED_STATE_VERSION_SENTINEL {
                // R-07: previously untouched contract mutated for the first time!
                if self.find_shared(addr).is_some() {
                    return Err(QuoteDependencyInvalidReason::SharedStateFirstWriteMutation);
                }
            } else {
                let Some(cur) = self.find_shared(addr) else {
                    return Err(QuoteDependencyInvalidReason::SharedStateWithdrawn);
                };
                if cur.version != expected_ver {
                    return Err(QuoteDependencyInvalidReason::SharedStateVersionChanged);
                }
            }
        }
        Ok(())
    }

    /// Evaluates a `mev_contracts::QuoteDependencyCheckRequest` using injected `RuntimeClock`
    /// and returns detailed stale venues / stale shared addresses.
    pub fn validate_check_request(
        &self,
        req: &QuoteDependencyCheckRequest,
        require_trusted_metadata: bool,
        clock: &dyn RuntimeClock,
    ) -> QuoteDependencyCheckResult {
        let now_ms = req.now_ms.unwrap_or_else(|| clock.now_unix_ms());
        let Some(head_hash) = parse_b256_strict(&req.head_hash) else {
            return QuoteDependencyCheckResult::invalid(
                "invalid_head_hash",
                Vec::new(),
                Vec::new(),
            );
        };
        let mut deps = QuoteDependencySet::default();
        for (vk, ver) in &req.pinned_venue_versions {
            deps.pinned_venue_versions.insert(vk.clone(), *ver);
        }
        for (addr_s, ver) in &req.shared_state_versions {
            let Some(addr) = parse_address_strict(addr_s) else {
                return QuoteDependencyCheckResult::invalid(
                    "invalid_shared_state_address",
                    Vec::new(),
                    vec![addr_s.clone()],
                );
            };
            deps.shared_state_versions.insert(addr, *ver);
        }

        let validation_req = QuoteDependencyValidationRequest {
            connection_epoch: req.connection_epoch,
            execution_epoch: None,
            head_hash: Some(head_hash),
            graph_generation: Some(req.graph_generation),
            target_block: Some(req.target_block),
            target_slot: None,
            deadline_ms: (req.frame_deadline_ms > 0).then_some(req.frame_deadline_ms),
            quote_expiry_ms: (req.quote_expiry_ms > 0).then_some(req.quote_expiry_ms),
            require_trusted_metadata,
            deps: deps.clone(),
        };

        match self.validate_quote_dependencies(&validation_req, now_ms) {
            Ok(()) => QuoteDependencyCheckResult::ok(),
            Err(reason) => {
                let mut stale_venues = Vec::new();
                for (vk, &expected_ver) in &deps.pinned_venue_versions {
                    match self.find_venue(vk) {
                        None => stale_venues.push(vk.clone()),
                        Some(cur)
                            if cur.version != expected_ver
                                || now_ms >= cur.expires_at_ms
                                || (require_trusted_metadata && !cur.has_trusted_meta) =>
                        {
                            stale_venues.push(vk.clone());
                        }
                        Some(_) => {}
                    }
                }
                let mut stale_shared = Vec::new();
                for (&addr, &expected_ver) in &deps.shared_state_versions {
                    let is_stale = if expected_ver == UNTOUCHED_SHARED_STATE_VERSION_SENTINEL {
                        self.find_shared(addr).is_some()
                    } else {
                        self.find_shared(addr)
                            .is_none_or(|cur| cur.version != expected_ver)
                    };
                    if is_stale {
                        stale_shared.push(format!("{addr:#x}"));
                    }
                }
                QuoteDependencyCheckResult::invalid(reason.as_str(), stale_venues, stale_shared)
            }
        }
    }
}

#[derive(Debug, Default)]
struct GuardedTrackersState {
    execution_context: Option<AuthoritativeExecutionContext>,
    trackers: BTreeMap<String, QuoteVersionTracker>,
}

impl GuardedTrackersState {
    fn get_or_create_tracker(&mut self, key: String) -> &mut QuoteVersionTracker {
        let ctx = self.execution_context;
        self.trackers.entry(key).or_insert_with(|| {
            let mut t = QuoteVersionTracker::new();
            if let Some(c) = ctx {
                match (c.head_hash, c.graph_generation) {
                    (Some(hh), Some(gg)) => t.set_execution_context(hh, gg, c.execution_epoch),
                    _ => t.clear_execution_context(c.execution_epoch),
                }
            }
            t
        })
    }
}

/// Guarded Bucket B `OverlayStore` combining `NativePropAmmOverlayStore` with live per-stream
/// `QuoteVersionTracker` state and authoritative [`AuthoritativeExecutionContext`] (`P0-11`, R-14).
///
/// Lock discipline (zero ABBA deadlock surface):
/// - `publish_overlay_guarded`: acquires `NativePropAmmOverlayStore` write lock, then acquires
///   `state.read()` inside the critical section.
/// - `read_fresh_overlay_validated`: reads `NativePropAmmOverlayStore` and releases it BEFORE
///   acquiring `state.read()` for secondary validation!
/// - Tracker mutations (`on_connect`, `on_disconnect`, `apply_snapshot`, `withdraw_venue`) NEVER
///   hold `state.write()` while acquiring `NativePropAmmOverlayStore` (always release `state`
///   lock before touching `store`!).
/// - `AuthoritativeExecutionContext` lives under the SAME `RwLock` as `trackers`, so any new
///   stream tracker created after a block commit inherits `{execution_epoch, head_hash, graph_generation}`
///   atomically (`P0-11`).
#[derive(Debug, Default)]
pub struct GuardedOverlayStore {
    store: NativePropAmmOverlayStore,
    state: RwLock<GuardedTrackersState>,
}

impl GuardedOverlayStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Direct read-only access to the underlying `NativePropAmmOverlayStore`.
    #[inline]
    pub fn inner_store(&self) -> &NativePropAmmOverlayStore {
        &self.store
    }

    #[inline]
    pub fn current_witness_epoch(&self, stream_name: &str) -> WitnessCacheEpochToken {
        self.store.current_witness_epoch(stream_name)
    }

    /// Returns the current authoritative block execution context stored inside this overlay store.
    pub fn authoritative_execution_context(&self) -> Option<AuthoritativeExecutionContext> {
        read_unpoisoned(&self.state).execution_context
    }

    pub fn on_stream_connect(&self, stream_name: &str, connection_epoch: u64) {
        let key = normalize_stream_key(stream_name);
        {
            let mut st = write_unpoisoned(&self.state);
            st.get_or_create_tracker(key.clone())
                .on_connect(connection_epoch);
        }
        let _ = self.store.clear_overlay(Some(&key));
    }

    pub fn on_stream_disconnect(
        &self,
        stream_name: &str,
        new_connection_epoch: u64,
    ) -> WitnessCacheEpochToken {
        let key = normalize_stream_key(stream_name);
        {
            let mut st = write_unpoisoned(&self.state);
            st.get_or_create_tracker(key.clone())
                .on_disconnect(new_connection_epoch);
        }
        self.store.clear_overlay(Some(&key))
    }

    pub fn set_execution_context_all(
        &self,
        head_hash: B256,
        graph_generation: u64,
        execution_epoch: u64,
    ) {
        let mut st = write_unpoisoned(&self.state);
        st.execution_context = Some(AuthoritativeExecutionContext {
            execution_epoch,
            head_hash: Some(head_hash),
            graph_generation: Some(graph_generation),
        });
        for tracker in st.trackers.values_mut() {
            tracker.set_execution_context(head_hash, graph_generation, execution_epoch);
        }
    }

    pub fn clear_for_new_head(&self, new_execution_epoch: u64) -> WitnessCacheEpochToken {
        {
            let mut st = write_unpoisoned(&self.state);
            st.execution_context = Some(AuthoritativeExecutionContext {
                execution_epoch: new_execution_epoch,
                head_hash: None,
                graph_generation: None,
            });
            for tracker in st.trackers.values_mut() {
                tracker.clear_execution_context(new_execution_epoch);
            }
        }
        self.store.clear_overlay(None)
    }

    /// Applies `snapshot` to an existing connected stream tracker (`P0-11`).
    ///
    /// Rejects cleanly if the stream was never connected, is currently disconnected, carries a
    /// mismatched `connection_epoch`, or carries a stale/duplicate `seq`.
    /// Also caches the pre-parsed `Arc<CanonicalStateDiff>` keyed by `(connection_epoch, seq)`
    /// for ~10 ns retrieval via [`Self::cached_state_diff`] (ZERO hex re-parsing inside `r2_ms`!).
    pub fn apply_snapshot(
        &self,
        snapshot: &StreamFrameSnapshot,
    ) -> Result<(), QuoteSnapshotRejectReason> {
        let key = normalize_stream_key(&snapshot.stream_name);
        let mut st = write_unpoisoned(&self.state);
        let Some(tracker) = st.trackers.get_mut(&key) else {
            return Err(QuoteSnapshotRejectReason::StreamDisconnected);
        };
        tracker.apply_snapshot(snapshot)
    }

    /// Retrieves the pre-parsed `Arc<CanonicalStateDiff>` cached during [`Self::apply_snapshot`]
    /// for `(stream_name, connection_epoch, seq)` in ~10 ns (ZERO hex parsing inside `r2_ms`!).
    #[inline]
    pub fn cached_state_diff(
        &self,
        stream_name: &str,
        connection_epoch: u64,
        seq: u64,
    ) -> Option<Arc<CanonicalStateDiff>> {
        let key = normalize_stream_key(stream_name);
        let st = read_unpoisoned(&self.state);
        st.trackers
            .get(&key)
            .and_then(|t| t.cached_state_diff(connection_epoch, seq))
    }

    pub fn withdraw_venue(&self, stream_name: &str, venue_key: &str) -> bool {
        let key = normalize_stream_key(stream_name);
        let mut st = write_unpoisoned(&self.state);
        st.trackers
            .get_mut(&key)
            .is_some_and(|t| t.withdraw_venue(venue_key))
    }

    pub fn withdraw_shared_contract(&self, stream_name: &str, contract: Address) -> bool {
        let key = normalize_stream_key(stream_name);
        let mut st = write_unpoisoned(&self.state);
        st.trackers
            .get_mut(&key)
            .is_some_and(|t| t.withdraw_shared_contract(contract))
    }

    /// Renews TTL on both `QuoteVersionTracker` and `NativePropAmmOverlayStore` WITHOUT bumping
    /// quote versions (R-09 / Protection #1).
    pub fn apply_keepalive(
        &self,
        stream_ev: &StreamKeepaliveEvent,
        overlay_ev: &PropAmmKeepaliveEvent,
    ) -> KeepaliveApplyResult {
        let key = normalize_stream_key(&stream_ev.stream_name);
        let tracker_ok = {
            let mut st = write_unpoisoned(&self.state);
            st.trackers
                .get_mut(&key)
                .is_some_and(|t| t.apply_keepalive(stream_ev))
        };
        if !tracker_ok {
            return KeepaliveApplyResult::Rejected(
                KeepaliveRejectReason::ContentVersionDigestMismatch,
            );
        }
        self.store.apply_keepalive(overlay_ev)
    }

    /// Executes a read-only closure against a stream's `QuoteVersionTracker`.
    pub fn with_tracker<R>(&self, stream_name: &str, f: impl FnOnce(&QuoteVersionTracker) -> R) -> Option<R> {
        let key = normalize_stream_key(stream_name);
        let st = read_unpoisoned(&self.state);
        st.trackers.get(&key).map(f)
    }

    /// Validates a `QuoteDependencyValidationRequest` against `stream_name`'s live tracker in `< 1 µs`.
    pub fn validate_quote_dependencies(
        &self,
        stream_name: &str,
        req: &QuoteDependencyValidationRequest,
        clock: &dyn RuntimeClock,
    ) -> Result<(), QuoteDependencyInvalidReason> {
        let key = normalize_stream_key(stream_name);
        let now_ms = clock.now_unix_ms();
        let st = read_unpoisoned(&self.state);
        let Some(tracker) = st.trackers.get(&key) else {
            return Err(QuoteDependencyInvalidReason::StreamDisconnected);
        };
        tracker.validate_quote_dependencies(req, now_ms)
    }

    /// R-14 Guarded Bucket B publication: checks ALL of
    /// 1. `witness_epoch` matches store's current epoch token;
    /// 2. `!cancel_flag.load(Ordering::Acquire)`;
    /// 3. `current_execution_epoch() == overlay.execution_epoch`;
    /// 4. Live stream `QuoteVersionTracker` confirms connected, `connection_epoch` match,
    ///    zero withdrawn/mutated `pinned_venue_versions` & `shared_state_versions` (incl. `0`-sentinel),
    ///    and non-expired TTL.
    ///
    /// All four checks execute inside the `NativePropAmmOverlayStore` critical section!
    #[allow(clippy::too_many_arguments)]
    pub fn publish_overlay_guarded(
        &self,
        input: PropAmmPublishInput,
        expected_witness_epoch: WitnessCacheEpochToken,
        cancel_flag: &AtomicBool,
        current_execution_epoch: impl Fn() -> u64,
        clock: &dyn RuntimeClock,
    ) -> PublishOverlayOutcome {
        let stream_key = normalize_stream_key(&input.overlay.stream_name);
        let overlay_exec_epoch = input.overlay.execution_epoch;
        let validation_req = overlay_validation_request(&input.overlay, false);
        let now_ms = clock.now_unix_ms();

        self.store.publish_overlay_guarded(
            input,
            Some(expected_witness_epoch),
            || {
                if cancel_flag.load(Ordering::Acquire) {
                    return false;
                }
                if current_execution_epoch() != overlay_exec_epoch {
                    return false;
                }
                let st = read_unpoisoned(&self.state);
                let Some(tracker) = st.trackers.get(&stream_key) else {
                    return false;
                };
                tracker
                    .validate_quote_dependencies(&validation_req, now_ms)
                    .is_ok()
            },
        )
    }

    /// R-14 Read-side secondary validation for Public Mempool / MEV-Blocker Bucket B consumers:
    /// loads from `NativePropAmmOverlayStore::get_fresh_overlay` and re-validates against the
    /// live `QuoteVersionTracker` + `expected_execution_epoch` so post-publish withdrawals,
    /// version changes, first-write mutations, or disconnects NEVER leak to downstream consumers!
    pub fn read_fresh_overlay_validated(
        &self,
        stream_opt: Option<&str>,
        query: &OverlayFreshnessQuery,
        expected_execution_epoch: u64,
    ) -> Option<Arc<PropAmmPublishedOverlay>> {
        if let Some(stream) = stream_opt.map(str::trim).filter(|s| !s.is_empty()) {
            let candidate = self.store.get_fresh_overlay(Some(stream), query)?;
            return self
                .secondary_validate_overlay(&candidate, query, expected_execution_epoch)
                .then_some(candidate);
        }
        // Check primary first, then secondary streams in deterministic sorted order.
        let candidates = self.store.get_fresh_overlays(query);
        let mut fallback: Option<Arc<PropAmmPublishedOverlay>> = None;
        for ov in candidates {
            if !self.secondary_validate_overlay(&ov, query, expected_execution_epoch) {
                continue;
            }
            if ov.stream_name == "bombora" {
                return Some(ov);
            }
            if fallback.is_none() {
                fallback = Some(ov);
            }
        }
        fallback
    }

    /// Returns all fresh, secondary-validated per-stream overlays (never merging stateDiff across streams).
    pub fn read_fresh_overlays_validated(
        &self,
        query: &OverlayFreshnessQuery,
        expected_execution_epoch: u64,
    ) -> Vec<Arc<PropAmmPublishedOverlay>> {
        self.store
            .get_fresh_overlays(query)
            .into_iter()
            .filter(|ov| self.secondary_validate_overlay(ov, query, expected_execution_epoch))
            .collect()
    }

    fn secondary_validate_overlay(
        &self,
        ov: &PropAmmPublishedOverlay,
        query: &OverlayFreshnessQuery,
        expected_execution_epoch: u64,
    ) -> bool {
        if ov.execution_epoch != expected_execution_epoch {
            return false;
        }
        let key = normalize_stream_key(&ov.stream_name);
        let req = overlay_validation_request(ov, query.require_trusted_metadata);
        let st = read_unpoisoned(&self.state);
        let Some(tracker) = st.trackers.get(&key) else {
            return false;
        };
        tracker
            .validate_quote_dependencies(&req, query.now_ms)
            .is_ok()
    }
}

fn overlay_validation_request(
    ov: &PropAmmPublishedOverlay,
    require_trusted_metadata: bool,
) -> QuoteDependencyValidationRequest {
    QuoteDependencyValidationRequest {
        connection_epoch: ov.connection_epoch,
        execution_epoch: Some(ov.execution_epoch),
        head_hash: Some(ov.head_hash),
        graph_generation: Some(ov.graph_generation),
        target_block: Some(ov.target_block),
        target_slot: ov.target_slot,
        deadline_ms: None,
        quote_expiry_ms: Some(ov.earliest_expires_at_ms),
        require_trusted_metadata,
        deps: QuoteDependencySet {
            pinned_venue_versions: ov.pinned_venue_versions.clone(),
            shared_state_versions: ov.shared_state_versions.clone(),
        },
    }
}

#[inline]
fn f64_ms_to_u64(v: f64) -> u64 {
    if v.is_finite() && v >= 0.0 && v <= u64::MAX as f64 {
        v as u64
    } else {
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::r2_overlay::probe_exec::parse_canonical_hex_diff;
    use alloy_primitives::address;

    fn mk_snapshot(
        stream_name: &str,
        connection_epoch: u64,
        seq: u64,
        merged_state_diff: BTreeMap<String, BTreeMap<String, String>>,
    ) -> StreamFrameSnapshot {
        StreamFrameSnapshot {
            stream_name: stream_name.to_string(),
            ws_url: "wss://example.invalid".to_string(),
            connection_epoch,
            seq,
            target_block: Some(26_708_684),
            target_slot: None,
            fee_recipient: None,
            has_trusted_metadata: true,
            received_at_ms: 1_798_200_000_000.0,
            earliest_expires_at_ms: 1_798_200_030_000.0,
            active_venue_count: 1,
            venues: Vec::new(),
            priced_addresses: Vec::new(),
            state_diff_addresses: Vec::new(),
            withdrawn_addresses: Vec::new(),
            conflicting_addresses: Vec::new(),
            merged_state_diff,
            state_diff_digest: format!("{:#x}", B256::ZERO),
            slot_count: 1,
            venue_input_digests: None,
        }
    }

    #[test]
    fn c11_cached_state_diff_matches_parse_canonical_hex_diff_and_clears_on_lifecycle() {
        let store = GuardedOverlayStore::new();
        store.on_stream_connect("titan-eu", 7);

        let oracle_a = address!("da7afeed00000000000000000000000000000001");
        let empty_acct = address!("000000000000000000000000000000000000beef");
        let slot1 = B256::repeat_byte(0x01);
        let val1 = B256::repeat_byte(0xaa);
        let mut raw = BTreeMap::new();
        raw.insert(
            format!("{oracle_a:#x}"),
            BTreeMap::from([(format!("{slot1:#x}"), format!("{val1:#x}"))]),
        );
        // Empty-slot address should also match `parse_canonical_hex_diff` 1:1 while NOT bumping active_shared.
        raw.insert(format!("{empty_acct:#x}"), BTreeMap::new());

        let snap = mk_snapshot("Titan-EU", 7, 42, raw.clone());
        store.apply_snapshot(&snap).expect("apply snapshot");

        let expected = parse_canonical_hex_diff(&raw);
        let cached1 = store
            .cached_state_diff("titan-eu", 7, 42)
            .expect("cached_state_diff must hit for matching (stream, epoch, seq)");
        let cached2 = store
            .cached_state_diff("  TITAN-EU ", 7, 42)
            .expect("case/whitespace-insensitive stream lookup");
        assert!(Arc::ptr_eq(&cached1, &cached2), "must return same Arc without cloning diff");
        assert_eq!(*cached1, expected);

        // Wrong epoch, seq, or stream MUST miss.
        assert!(store.cached_state_diff("titan-eu", 6, 42).is_none());
        assert!(store.cached_state_diff("titan-eu", 7, 43).is_none());
        assert!(store.cached_state_diff("bombora", 7, 42).is_none());

        // Empty-slot address must NOT have entered active_shared.
        assert_eq!(
            store.with_tracker("titan-eu", |t| t.shared_state_version(empty_acct)),
            Some(None)
        );
        assert_eq!(
            store.with_tracker("titan-eu", |t| t.shared_state_version(oracle_a)),
            Some(Some(1))
        );

        // NewHead clears cached state diffs.
        let _ = store.clear_for_new_head(2);
        assert!(store.cached_state_diff("titan-eu", 7, 42).is_none());

        // Re-apply on seq 43, then disconnect clears cached state diffs.
        let snap2 = mk_snapshot("titan-eu", 7, 43, raw);
        store.apply_snapshot(&snap2).expect("apply seq 43");
        assert!(store.cached_state_diff("titan-eu", 7, 43).is_some());
        let _ = store.on_stream_disconnect("titan-eu", 8);
        assert!(store.cached_state_diff("titan-eu", 7, 43).is_none());
    }
}
