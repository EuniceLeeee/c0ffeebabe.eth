//! Per-account nonce allocator, `cancel_gen` tracking, and R-15 `active_submitted` order
//! state machine preserving `remote_order_unknown` across HTTP/Wave-2 timeouts (`#![forbid(unsafe_code)]`).

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet};

use alloy_primitives::{Address, B256, U256};
use mev_contracts::{WaveCandidate, WaveChannelKind};

/// Active submitted order entry preserved across Wave 1 -> Wave 2 replacements and
/// R-15 `remote_order_unknown` transport timeouts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveSubmittedOrder {
    pub stream_name: String,
    pub target_block: u64,
    pub logical_replacement_uuid: String,
    pub wire_replacement_uuid: String,
    pub cancel_gen: u32,
    pub revision: u64,
    pub wave_index: u32,
    pub nonce: u64,
    pub signed_tx_hash: B256,
    pub coinbase_bid_wei: U256,
    pub channel: WaveChannelKind,
    /// Cumulative `SessionSpendBudget` wei committed across the initial submission and any
    /// replacements for this pending `(signer, target_block, logical_replacement_uuid)` order.
    pub committed_spend_wei: U256,
    /// R-15 invariant: set `true` when HTTP/transport timed out after dispatch;
    /// MUST NOT roll back `active_submitted` state!
    pub remote_order_unknown: bool,
    /// Union of pinned venue versions across active / uncertain orders so subsequent
    /// withdrawals still trigger revocation.
    pub pinned_venue_versions: BTreeMap<String, u64>,
    /// Union of shared-state contract versions across active / uncertain orders.
    pub shared_state_versions: BTreeMap<String, u64>,
}

/// Single authoritative per-signer nonce allocator & order state machine (`P0-13`).
pub type NonceManager = SubmitterOrderState;

/// Tracks a currently in-flight live HTTP dispatch for `(signer, target_block, logical_replacement_uuid)`
/// so non-blocking back-to-back frames with byte-identical `signed_tx_hash` deduplicate cleanly
/// before the first HTTP response settles.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct InFlightDispatchRecord {
    signed_tx_hash: B256,
    nonce: u64,
    revision: u64,
    channel: WaveChannelKind,
    cancel_gen: u32,
}

/// Deterministic nonce & replacement-slot coordinator (`#![forbid(unsafe_code)]`, `P0-13`).
#[derive(Debug, Default)]
pub struct SubmitterOrderState {
    /// Signers whose on-chain pending nonce has been explicitly synced via `sync_onchain_nonce`.
    synced_signers: BTreeSet<Address>,
    /// On-chain confirmed/pending baseline nonce per signer address.
    next_nonce_by_signer: BTreeMap<Address, u64>,
    /// Confirmed nonce floor per signer (`confirmed_nonce + 1` or synced pending floor).
    confirmed_floor_by_signer: BTreeMap<Address, u64>,
    /// Currently in-flight allocated nonces per signer awaiting confirmation or definite drop.
    in_flight_nonces_by_signer: BTreeMap<Address, BTreeSet<u64>>,
    /// Definitively dropped nonces eligible for safe gap-filling reuse (`>= confirmed_floor`).
    dropped_reusable_nonces_by_signer: BTreeMap<Address, BTreeSet<u64>>,
    /// Pinned nonce per `(signer, target_block, logical_replacement_uuid)` so Wave 2 replacement
    /// reuses the EXACT same nonce and can NEVER double-execute on-chain.
    pinned_nonces: BTreeMap<(Address, u64, String), u64>,
    /// Shared executable base nonce per `(signer, target_block)` so ALL auto-nonce
    /// (`candidate.nonce == 0`) candidates targeting the SAME `(signer, target_block)`
    /// unconditionally share the single block-pinned pending nonce (ZERO nonce gap!)
    /// regardless of `stream_name` or logical UUID format.
    block_shared_nonce: BTreeMap<(Address, u64), u64>,
    /// Currently in-flight live HTTP dispatches keyed by `(signer, target_block, logical_replacement_uuid)`.
    in_flight_dispatches: BTreeMap<(Address, u64, String), InFlightDispatchRecord>,
    /// Monotonic `cancel_gen` per `logical_replacement_uuid`.
    cancel_gen_by_logical: BTreeMap<String, u32>,
    /// Highest cancelled revision per `logical_replacement_uuid` so late pre-cancel waves fail closed.
    cancelled_floor_revision: BTreeMap<String, u64>,
    /// Monotonic local revision counter.
    next_revision: u64,
    /// Highest canonical head block reconciled via `reconcile_onchain_head`, preventing
    /// late-arriving async HTTP receipts for already-mined blocks from resurrecting expired
    /// orders or clobbering freshly allocated nonces for subsequent blocks.
    last_reconciled_head_block: u64,
    /// Active submitted orders keyed by `logical_replacement_uuid`.
    active_submitted: BTreeMap<String, ActiveSubmittedOrder>,
}

impl SubmitterOrderState {
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns `true` iff `sync_onchain_nonce` (or `set_onchain_nonce`) has been called for `signer`.
    pub fn is_nonce_synced(&self, signer: Address) -> bool {
        self.synced_signers.contains(&signer)
    }

    /// Returns the currently tracked next nonce baseline for `signer`, if synced/initialized.
    pub fn next_nonce(&self, signer: Address) -> Option<u64> {
        self.next_nonce_by_signer.get(&signer).copied()
    }

    /// Returns currently tracked in-flight nonces for `signer`.
    pub fn in_flight_nonces(&self, signer: Address) -> Vec<u64> {
        self.in_flight_nonces_by_signer
            .get(&signer)
            .map(|s| s.iter().copied().collect())
            .unwrap_or_default()
    }

    /// Returns `true` iff `target_block` has already been mined/superseded by a reconciled
    /// canonical head block (`target_block <= last_reconciled_head_block`).
    pub fn is_target_block_expired(&self, target_block: u64) -> bool {
        self.last_reconciled_head_block > 0 && target_block <= self.last_reconciled_head_block
    }

    /// Returns `true` iff `nonce` is strictly below the reconciled confirmed nonce floor for `signer`.
    pub fn is_nonce_confirmed(&self, signer: Address, nonce: u64) -> bool {
        self.confirmed_floor_by_signer
            .get(&signer)
            .copied()
            .is_some_and(|floor| nonce < floor)
    }

    /// Synchronizes the known on-chain pending nonce for `signer` (`P0-13`).
    ///
    /// Marks `signer` synced, prunes in-flight/reusable/pinned nonces strictly below
    /// `onchain_pending_nonce`, and supports clean restart / pending-tx recovery when no
    /// higher local nonces remain in-flight.
    pub fn sync_onchain_nonce(&mut self, signer: Address, onchain_pending_nonce: u64) {
        self.synced_signers.insert(signer);
        let floor = self.confirmed_floor_by_signer.entry(signer).or_insert(0);
        if onchain_pending_nonce > *floor {
            *floor = onchain_pending_nonce;
        }
        if let Some(in_flight) = self.in_flight_nonces_by_signer.get_mut(&signer) {
            in_flight.retain(|&n| n >= onchain_pending_nonce);
        }
        if let Some(reusable) = self.dropped_reusable_nonces_by_signer.get_mut(&signer) {
            reusable.retain(|&n| n >= onchain_pending_nonce);
        }
        self.pinned_nonces
            .retain(|(s, _, _), n| *s != signer || *n >= onchain_pending_nonce);
        self.block_shared_nonce
            .retain(|(s, _), n| *s != signer || *n >= onchain_pending_nonce);

        let has_higher_in_flight = self
            .in_flight_nonces_by_signer
            .get(&signer)
            .is_some_and(|s| !s.is_empty());
        let entry = self
            .next_nonce_by_signer
            .entry(signer)
            .or_insert(onchain_pending_nonce);
        if !has_higher_in_flight || onchain_pending_nonce > *entry {
            *entry = onchain_pending_nonce;
        }
        let next_bound = *entry;
        if let Some(reusable) = self.dropped_reusable_nonces_by_signer.get_mut(&signer) {
            reusable.retain(|&n| n >= onchain_pending_nonce && n < next_bound);
        }
    }

    /// Forces an exact on-chain nonce baseline (e.g. after reorg/startup reset).
    pub fn set_onchain_nonce(&mut self, signer: Address, nonce: u64) {
        self.synced_signers.insert(signer);
        self.confirmed_floor_by_signer.insert(signer, nonce);
        self.next_nonce_by_signer.insert(signer, nonce);
        self.in_flight_nonces_by_signer.remove(&signer);
        self.dropped_reusable_nonces_by_signer.remove(&signer);
        self.pinned_nonces.retain(|(s, _, _), _| *s != signer);
        self.block_shared_nonce.retain(|(s, _), _| *s != signer);
        self.in_flight_dispatches.retain(|(s, _, _), _| *s != signer);
    }

    /// Authoritative nonce allocation supporting `candidate.nonce == 0` auto-assignment,
    /// replacement-slot nonce reuse, and fail-closed unsynced rejection in live broadcast mode (`P0-13`).
    pub fn try_allocate_nonce(
        &mut self,
        signer: Address,
        candidate: &WaveCandidate,
        require_synced: bool,
    ) -> Result<u64, String> {
        if require_synced && !self.synced_signers.contains(&signer) {
            return Err(format!(
                "nonce_not_synced: sync_onchain_nonce must be called for {signer:#x} before live broadcast"
            ));
        }

        let key = (
            signer,
            candidate.target_block,
            candidate.logical_replacement_uuid.clone(),
        );
        if let Some(&pinned) = self.pinned_nonces.get(&key) {
            self.in_flight_nonces_by_signer
                .entry(signer)
                .or_default()
                .insert(pinned);
            return Ok(pinned);
        }

        // Reuse the lowest definitively dropped nonce (gap fill strictly below `current_next`)
        // when auto-allocating (`nonce == 0`) or when the candidate nonce is at or below the hole.
        let floor = self
            .confirmed_floor_by_signer
            .get(&signer)
            .copied()
            .unwrap_or(0);

        // Module A (unconditional same-block shared nonce): Every bundle we submit contains ONLY
        // ONE of our own transactions. Therefore for any `(signer, target_block)`, ALL auto-nonce
        // (`candidate.nonce == 0`) candidates unconditionally share the single block-pinned
        // executable `block_shared_nonce` regardless of `stream_name` or logical UUID format
        // (including same-stream competing victims and `#c{cancel_gen}` cancel re-emits).
        if candidate.nonce == 0 {
            if let Some(&shared_nonce) = self
                .block_shared_nonce
                .get(&(signer, candidate.target_block))
            {
                if shared_nonce >= floor {
                    self.in_flight_nonces_by_signer
                        .entry(signer)
                        .or_default()
                        .insert(shared_nonce);
                    self.pinned_nonces.insert(key, shared_nonce);
                    return Ok(shared_nonce);
                }
            }
        }

        let current_next = self
            .next_nonce_by_signer
            .get(&signer)
            .copied()
            .unwrap_or(floor)
            .max(floor);
        if let Some(reusable) = self.dropped_reusable_nonces_by_signer.get_mut(&signer) {
            reusable.retain(|&n| n >= floor && n < current_next);
            if let Some(&hole) = reusable.iter().next() {
                if candidate.nonce == 0 || candidate.nonce <= hole {
                    reusable.remove(&hole);
                    self.in_flight_nonces_by_signer
                        .entry(signer)
                        .or_default()
                        .insert(hole);
                    self.pinned_nonces.insert(key, hole);
                    if candidate.nonce == 0 {
                        self.block_shared_nonce
                            .insert((signer, candidate.target_block), hole);
                    }
                    return Ok(hole);
                }
            }
        }

        let next = self.next_nonce_by_signer.entry(signer).or_insert(floor);
        if *next < floor {
            *next = floor;
        }
        let chosen = if candidate.nonce == 0 || candidate.nonce < *next {
            *next
        } else {
            candidate.nonce
        };
        *next = chosen.saturating_add(1);
        self.in_flight_nonces_by_signer
            .entry(signer)
            .or_default()
            .insert(chosen);
        self.pinned_nonces.insert(key, chosen);
        if candidate.nonce == 0 {
            self.block_shared_nonce
                .insert((signer, candidate.target_block), chosen);
        }
        Ok(chosen)
    }

    /// Allocates or reuses the exact nonce for `(signer, candidate.target_block, candidate.logical_replacement_uuid)`.
    ///
    /// Delegates to [`Self::try_allocate_nonce`] with `require_synced = false` for dry-run / legacy callers.
    pub fn allocate_nonce(&mut self, signer: Address, candidate: &WaveCandidate) -> u64 {
        self.try_allocate_nonce(signer, candidate, false)
            .unwrap_or(candidate.nonce)
    }

    /// Records on-chain confirmation of `nonce` for `signer`, advancing confirmed/next nonce floors
    /// and pruning superseded pinned slots (`P0-13`).
    pub fn on_tx_confirmed(&mut self, signer: Address, nonce: u64) {
        let next_floor = nonce.saturating_add(1);
        if let Some(in_flight) = self.in_flight_nonces_by_signer.get_mut(&signer) {
            in_flight.retain(|&n| n >= next_floor);
        }
        if let Some(reusable) = self.dropped_reusable_nonces_by_signer.get_mut(&signer) {
            reusable.retain(|&n| n >= next_floor);
        }
        let floor = self.confirmed_floor_by_signer.entry(signer).or_insert(0);
        if next_floor > *floor {
            *floor = next_floor;
        }
        let next = self.next_nonce_by_signer.entry(signer).or_insert(0);
        if next_floor > *next {
            *next = next_floor;
        }
        self.pinned_nonces
            .retain(|(s, _, _), n| *s != signer || *n >= next_floor);
        self.block_shared_nonce
            .retain(|(s, _), n| *s != signer || *n >= next_floor);
    }

    /// Releases a specific order's pinned slot on definite pre-send abort or channel rejection
    /// before delegating to [`Self::on_tx_dropped`], so a rejected candidate cleans up its own
    /// slot without disturbing another active candidate sharing the same block-pinned nonce.
    pub fn on_order_tx_dropped(
        &mut self,
        signer: Address,
        target_block: u64,
        logical_replacement_uuid: &str,
        nonce: u64,
    ) {
        let uuid_still_active = self.active_submitted.contains_key(logical_replacement_uuid)
            || self.in_flight_dispatches.contains_key(&(
                signer,
                target_block,
                logical_replacement_uuid.to_string(),
            ));
        if !uuid_still_active {
            self.pinned_nonces
                .remove(&(signer, target_block, logical_replacement_uuid.to_string()));
        }
        let still_pinned_by_other = self
            .pinned_nonces
            .iter()
            .any(|((s, _, _), &n)| *s == signer && n == nonce);
        if !still_pinned_by_other {
            self.on_tx_dropped(signer, nonce);
        }
    }

    /// Records definite pre-send abort or confirmed rejection of `nonce` for `signer` (`P0-13`).
    ///
    /// Preserves R-15 safety: if any active order with `nonce` is marked `remote_order_unknown`,
    /// the nonce is NOT recycled! Otherwise cleanly rolls back the top nonce or queues it for
    /// gap-filling reuse so rejected candidates never permanently leak nonces.
    pub fn on_tx_dropped(&mut self, signer: Address, nonce: u64) {
        // R-15: NEVER release a nonce held by an active confirmed, uncertain, or in-flight order!
        let still_held_active = self
            .active_submitted
            .values()
            .any(|o| o.nonce == nonce)
            || self
                .in_flight_dispatches
                .iter()
                .any(|((s, _, _), rec)| *s == signer && rec.nonce == nonce);
        if still_held_active {
            return;
        }

        if let Some(in_flight) = self.in_flight_nonces_by_signer.get_mut(&signer) {
            in_flight.remove(&nonce);
        }
        self.pinned_nonces
            .retain(|(s, _, _), n| !(*s == signer && *n == nonce));
        self.block_shared_nonce
            .retain(|(s, _), n| !(*s == signer && *n == nonce));

        let floor = self
            .confirmed_floor_by_signer
            .get(&signer)
            .copied()
            .unwrap_or(0);
        if nonce < floor {
            return;
        }

        let has_higher_in_flight = self
            .in_flight_nonces_by_signer
            .get(&signer)
            .is_some_and(|s| s.iter().any(|&n| n >= nonce));

        let next = self.next_nonce_by_signer.entry(signer).or_insert(floor);
        if !has_higher_in_flight && *next == nonce.saturating_add(1) {
            *next = nonce;
            // Collapse any contiguous dropped nonces sitting directly below `*next`.
            if let Some(reusable) = self.dropped_reusable_nonces_by_signer.get_mut(&signer) {
                while *next > floor {
                    let prev = *next - 1;
                    if reusable.remove(&prev) {
                        *next = prev;
                    } else {
                        break;
                    }
                }
            }
        } else {
            self.dropped_reusable_nonces_by_signer
                .entry(signer)
                .or_default()
                .insert(nonce);
        }
    }

    /// Returns the effective `cancel_gen` for `logical_replacement_uuid`, incorporating any higher
    /// caller-supplied `candidate_cancel_gen`.
    pub fn current_cancel_gen(&self, logical_replacement_uuid: &str) -> u32 {
        self.cancel_gen_by_logical
            .get(logical_replacement_uuid)
            .copied()
            .unwrap_or(0)
    }

    /// Formats the generation-scoped logical key used to derive disjoint wire UUIDs after cancel.
    pub fn scoped_logical_key(logical_replacement_uuid: &str, cancel_gen: u32) -> String {
        if cancel_gen > 0 {
            format!("{logical_replacement_uuid}#c{cancel_gen}")
        } else {
            logical_replacement_uuid.to_string()
        }
    }

    /// Allocates the next monotonic revision (always strictly greater than prior revisions).
    pub fn next_revision(&mut self, candidate_revision: u64) -> u64 {
        self.next_revision = self
            .next_revision
            .saturating_add(1)
            .max(candidate_revision);
        self.next_revision
    }

    /// Returns true if `revision` has already been superseded by a revocation for `logical_replacement_uuid`.
    pub fn is_revision_cancelled(&self, logical_replacement_uuid: &str, revision: u64) -> bool {
        self.cancelled_floor_revision
            .get(logical_replacement_uuid)
            .copied()
            .is_some_and(|floor| revision <= floor)
    }

    /// Records a confirmed live submission into `active_submitted`, stamping real `revision` & `cancel_gen`.
    #[expect(clippy::too_many_arguments, reason = "explicit typed active order fields")]
    pub fn record_confirmed_submission(
        &mut self,
        candidate: &WaveCandidate,
        wire_replacement_uuid: String,
        cancel_gen: u32,
        revision: u64,
        nonce: u64,
        signed_tx_hash: B256,
        channel: WaveChannelKind,
    ) {
        if self.is_target_block_expired(candidate.target_block) {
            return;
        }
        let mut pinned_venues = BTreeMap::new();
        for (vk, ver) in &candidate.pinned_venue_versions {
            pinned_venues.insert(vk.clone(), *ver);
        }
        let mut shared_versions = BTreeMap::new();
        for (addr, ver) in &candidate.shared_state_versions {
            shared_versions.insert(addr.clone(), *ver);
        }
        let prior_committed_spend_wei = self
            .active_submitted
            .get(&candidate.logical_replacement_uuid)
            .filter(|existing| existing.target_block == candidate.target_block)
            .map(|existing| existing.committed_spend_wei)
            .unwrap_or(U256::ZERO);
        self.active_submitted.insert(
            candidate.logical_replacement_uuid.clone(),
            ActiveSubmittedOrder {
                stream_name: candidate.stream_name.clone(),
                target_block: candidate.target_block,
                logical_replacement_uuid: candidate.logical_replacement_uuid.clone(),
                wire_replacement_uuid,
                cancel_gen,
                revision,
                wave_index: candidate.wave_index,
                nonce,
                signed_tx_hash,
                coinbase_bid_wei: candidate.coinbase_bid_wei,
                channel,
                committed_spend_wei: prior_committed_spend_wei,
                remote_order_unknown: false,
                pinned_venue_versions: pinned_venues,
                shared_state_versions: shared_versions,
            },
        );
    }

    /// R-15 invariant: on HTTP/transport timeout after dispatch, sets `remote_order_unknown = true`
    /// and preserves the UNION of active dependencies without rolling back `active_submitted`!
    #[expect(clippy::too_many_arguments, reason = "explicit typed R-15 timeout preservation fields")]
    pub fn record_remote_order_unknown(
        &mut self,
        candidate: &WaveCandidate,
        wire_replacement_uuid: String,
        cancel_gen: u32,
        revision: u64,
        nonce: u64,
        signed_tx_hash: B256,
        channel: WaveChannelKind,
    ) {
        if self.is_target_block_expired(candidate.target_block) {
            return;
        }
        if let Some(existing) = self
            .active_submitted
            .get_mut(&candidate.logical_replacement_uuid)
        {
            existing.remote_order_unknown = true;
            existing.revision = existing.revision.max(revision);
            existing.cancel_gen = existing.cancel_gen.max(cancel_gen);
            existing.wave_index = existing.wave_index.max(candidate.wave_index);
            if candidate.coinbase_bid_wei > existing.coinbase_bid_wei {
                existing.coinbase_bid_wei = candidate.coinbase_bid_wei;
            }
            // R-15: Preserve the union of pinned venues and shared state dependencies across
            // Wave 1 and uncertain Wave 2 so withdrawing ANY venue from either wave still revokes!
            for (vk, ver) in &candidate.pinned_venue_versions {
                existing
                    .pinned_venue_versions
                    .entry(vk.clone())
                    .and_modify(|v| *v = (*v).max(*ver))
                    .or_insert(*ver);
            }
            for (addr, ver) in &candidate.shared_state_versions {
                existing
                    .shared_state_versions
                    .entry(addr.clone())
                    .and_modify(|v| *v = (*v).max(*ver))
                    .or_insert(*ver);
            }
        } else {
            let mut pinned_venues = BTreeMap::new();
            for (vk, ver) in &candidate.pinned_venue_versions {
                pinned_venues.insert(vk.clone(), *ver);
            }
            let mut shared_versions = BTreeMap::new();
            for (addr, ver) in &candidate.shared_state_versions {
                shared_versions.insert(addr.clone(), *ver);
            }
            self.active_submitted.insert(
                candidate.logical_replacement_uuid.clone(),
                ActiveSubmittedOrder {
                    stream_name: candidate.stream_name.clone(),
                    target_block: candidate.target_block,
                    logical_replacement_uuid: candidate.logical_replacement_uuid.clone(),
                    wire_replacement_uuid,
                    cancel_gen,
                    revision,
                    wave_index: candidate.wave_index,
                    nonce,
                    signed_tx_hash,
                    coinbase_bid_wei: candidate.coinbase_bid_wei,
                    channel,
                    committed_spend_wei: U256::ZERO,
                    remote_order_unknown: true,
                    pinned_venue_versions: pinned_venues,
                    shared_state_versions: shared_versions,
                },
            );
        }
    }

    /// Accumulates committed `SessionSpendBudget` wei onto the active pending order for
    /// `(signer, target_block, logical_replacement_uuid)` so missed-block reconciliation can
    /// refund the exact unpaid amount while confirmed on-chain orders remain permanently charged.
    pub fn record_order_committed_spend(
        &mut self,
        _signer: Address,
        target_block: u64,
        logical_replacement_uuid: &str,
        amount_wei: U256,
    ) -> bool {
        if amount_wei.is_zero() {
            return false;
        }
        if let Some(order) = self.active_submitted.get_mut(logical_replacement_uuid) {
            if order.target_block == target_block {
                order.committed_spend_wei = order.committed_spend_wei.saturating_add(amount_wei);
                return true;
            }
        }
        false
    }

    /// Records an in-flight live HTTP dispatch for `(signer, target_block, logical_replacement_uuid)`
    /// so back-to-back byte-identical waves deduplicate even before HTTP settles.
    #[expect(clippy::too_many_arguments, reason = "explicit typed in-flight dispatch fields")]
    pub fn record_in_flight_dispatch(
        &mut self,
        signer: Address,
        target_block: u64,
        logical_replacement_uuid: &str,
        signed_tx_hash: B256,
        nonce: u64,
        revision: u64,
        channel: WaveChannelKind,
        cancel_gen: u32,
    ) {
        if self.is_target_block_expired(target_block) {
            return;
        }
        self.in_flight_dispatches.insert(
            (signer, target_block, logical_replacement_uuid.to_string()),
            InFlightDispatchRecord {
                signed_tx_hash,
                nonce,
                revision,
                channel,
                cancel_gen,
            },
        );
    }

    /// Clears an in-flight live HTTP dispatch record when its corresponding `revision` settles.
    pub fn clear_in_flight_dispatch(
        &mut self,
        signer: Address,
        target_block: u64,
        logical_replacement_uuid: &str,
        revision: u64,
    ) {
        let key = (signer, target_block, logical_replacement_uuid.to_string());
        if self
            .in_flight_dispatches
            .get(&key)
            .is_some_and(|rec| rec.revision == revision)
        {
            self.in_flight_dispatches.remove(&key);
        }
    }

    /// Checks whether an active submitted (or currently in-flight) order already exists for the
    /// exact `(signer, target_block, logical_replacement_uuid)` with byte-identical `signed_tx_hash`.
    ///
    /// Returns `Some((channel, cancel_gen, revision, remote_order_unknown))` on an exact match.
    pub fn matching_active_or_in_flight_tx_hash(
        &self,
        signer: Address,
        target_block: u64,
        logical_replacement_uuid: &str,
        signed_tx_hash: B256,
    ) -> Option<(WaveChannelKind, u32, u64, bool)> {
        let key = (signer, target_block, logical_replacement_uuid.to_string());
        if let Some(order) = self.active_submitted.get(logical_replacement_uuid) {
            if order.target_block == target_block && order.signed_tx_hash == signed_tx_hash {
                let signer_matches = self
                    .pinned_nonces
                    .get(&key)
                    .is_none_or(|&pinned| pinned == order.nonce);
                if signer_matches {
                    return Some((
                        order.channel,
                        order.cancel_gen,
                        order.revision,
                        order.remote_order_unknown,
                    ));
                }
            }
        }
        if let Some(rec) = self.in_flight_dispatches.get(&key) {
            if rec.signed_tx_hash == signed_tx_hash {
                return Some((rec.channel, rec.cancel_gen, rec.revision, false));
            }
        }
        None
    }

    /// Marks an active order revoked (advancing `cancel_gen` & `cancelled_floor_revision`).
    /// When `remote_unknown` is `true` (cancel HTTP timed out), keeps the order marked
    /// `remote_order_unknown = true` in `active_submitted` per R-15 instead of erasing it!
    pub fn mark_revoked(
        &mut self,
        logical_replacement_uuid: &str,
        requested_cancel_gen: u32,
        remote_unknown: bool,
    ) -> (u32, Option<ActiveSubmittedOrder>) {
        let cur_gen = self.current_cancel_gen(logical_replacement_uuid);
        let next_gen = cur_gen.saturating_add(1).max(requested_cancel_gen);
        self.cancel_gen_by_logical
            .insert(logical_replacement_uuid.to_string(), next_gen);
        let floor = self.next_revision;
        self.cancelled_floor_revision
            .entry(logical_replacement_uuid.to_string())
            .and_modify(|f| *f = (*f).max(floor))
            .or_insert(floor);
        self.in_flight_dispatches
            .retain(|(_, _, uuid), _| uuid != logical_replacement_uuid);

        if remote_unknown {
            if let Some(order) = self.active_submitted.get_mut(logical_replacement_uuid) {
                order.remote_order_unknown = true;
                order.cancel_gen = next_gen;
                return (next_gen, Some(order.clone()));
            }
            return (next_gen, None);
        }

        let removed = self.active_submitted.remove(logical_replacement_uuid);
        (next_gen, removed)
    }

    /// Updates an active order after atomic Wave 2 replacement succeeds (or marks `remote_order_unknown` on timeout).
    pub fn record_replacement_outcome(&mut self, input: ReplacementOutcomeInput<'_>) {
        let rev = self.next_revision(0);
        if let Some(existing) = self.active_submitted.get_mut(input.logical_replacement_uuid) {
            existing.wire_replacement_uuid = input.wire_replacement_uuid;
            existing.revision = rev;
            existing.cancel_gen = existing.cancel_gen.max(input.cancel_gen);
            existing.wave_index = existing.wave_index.saturating_add(1);
            existing.signed_tx_hash = input.tx_hash;
            existing.nonce = input.nonce;
            existing.remote_order_unknown = existing.remote_order_unknown || input.remote_unknown;
        } else {
            self.active_submitted.insert(
                input.logical_replacement_uuid.to_string(),
                ActiveSubmittedOrder {
                    stream_name: input.stream_name.to_string(),
                    target_block: input.target_block,
                    logical_replacement_uuid: input.logical_replacement_uuid.to_string(),
                    wire_replacement_uuid: input.wire_replacement_uuid,
                    cancel_gen: input.cancel_gen,
                    revision: rev,
                    wave_index: 2,
                    nonce: input.nonce,
                    signed_tx_hash: input.tx_hash,
                    coinbase_bid_wei: U256::ZERO,
                    channel: input.channel,
                    committed_spend_wei: U256::ZERO,
                    remote_order_unknown: input.remote_unknown,
                    pinned_venue_versions: BTreeMap::new(),
                    shared_state_versions: BTreeMap::new(),
                },
            );
        }
    }
}

/// Parameters for [`SubmitterOrderState::record_replacement_outcome`].
#[derive(Debug, Clone)]
pub struct ReplacementOutcomeInput<'a> {
    pub logical_replacement_uuid: &'a str,
    pub wire_replacement_uuid: String,
    pub target_block: u64,
    pub stream_name: &'a str,
    pub cancel_gen: u32,
    pub tx_hash: B256,
    pub nonce: u64,
    pub channel: WaveChannelKind,
    pub remote_unknown: bool,
}

/// Deterministic result of reconciling local `NonceManager` state against a newly observed
/// canonical head block and on-chain pending nonce (`P0-13`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NonceReconciliationOutcome {
    /// Active submitted orders whose `nonce < onchain_pending_nonce` (consumed/confirmed on-chain).
    pub confirmed_orders: Vec<ActiveSubmittedOrder>,
    /// Active submitted orders whose `target_block <= head_block` while `nonce >= onchain_pending_nonce`
    /// (missed their target block and safely dropped/reclaimed).
    pub dropped_aged_orders: Vec<ActiveSubmittedOrder>,
    /// Number of remaining live active orders targeting future blocks (`target_block > head_block`).
    pub remaining_active_orders: usize,
    /// Authoritative next local nonce after reconciliation.
    pub next_local_nonce: u64,
}

impl SubmitterOrderState {

    pub fn active_order(&self, logical_replacement_uuid: &str) -> Option<&ActiveSubmittedOrder> {
        self.active_submitted.get(logical_replacement_uuid)
    }

    pub fn active_orders(&self) -> Vec<ActiveSubmittedOrder> {
        self.active_submitted.values().cloned().collect()
    }

    /// Reconciles active submitted orders, pinned replacement slots, and in-flight nonces against
    /// a newly observed canonical head block and authoritative on-chain pending nonce (`P0-13`).
    ///
    /// - Any active order with `nonce < onchain_pending_nonce` is marked confirmed and removed.
    /// - Any remaining active order with `target_block <= head_block` (and `nonce >= onchain_pending_nonce`)
    ///   missed its target block; it is evicted and its nonce is released via `on_tx_dropped` for
    ///   safe reuse or rollback.
    /// - Finally synchronizes `sync_onchain_nonce(signer, onchain_pending_nonce)` and prunes
    ///   expired pinned nonces (`target_block <= head_block`).
    pub fn reconcile_onchain_head(
        &mut self,
        signer: Address,
        head_block: u64,
        onchain_pending_nonce: u64,
    ) -> NonceReconciliationOutcome {
        self.last_reconciled_head_block = self.last_reconciled_head_block.max(head_block);

        let mut confirmed_keys = Vec::new();
        let mut dropped_keys = Vec::new();
        for (key, order) in &self.active_submitted {
            if order.nonce < onchain_pending_nonce {
                confirmed_keys.push(key.clone());
            } else if order.target_block <= head_block {
                dropped_keys.push(key.clone());
            }
        }

        let mut confirmed_orders = Vec::with_capacity(confirmed_keys.len());
        for key in confirmed_keys {
            if let Some(order) = self.active_submitted.remove(&key) {
                confirmed_orders.push(order);
            }
        }

        let mut dropped_aged_orders = Vec::with_capacity(dropped_keys.len());
        for key in dropped_keys {
            if let Some(order) = self.active_submitted.remove(&key) {
                dropped_aged_orders.push(order);
            }
        }

        for order in &confirmed_orders {
            self.on_tx_confirmed(signer, order.nonce);
        }

        // Reclaim expired pinned slots (`target_block <= head_block`) as well so non-blocking
        // in-flight allocations whose HTTP responses haven't returned before head cutover do NOT
        // leak permanently in `in_flight_nonces_by_signer` and drift `next_nonce`!
        self.in_flight_dispatches
            .retain(|(s, tb, _), rec| {
                !(*s == signer && (*tb <= head_block || rec.nonce < onchain_pending_nonce))
            });
        self.block_shared_nonce
            .retain(|(s, tb), n| !(*s == signer && (*tb <= head_block || *n < onchain_pending_nonce)));
        let mut expired_pinned_nonces = Vec::new();
        self.pinned_nonces.retain(|(s, tb, _), n| {
            if *s == signer && *tb <= head_block {
                expired_pinned_nonces.push(*n);
                false
            } else {
                true
            }
        });

        // Release dropped nonces in descending order so contiguous nonces roll back cleanly into
        // `next_nonce` without leaving gaps.
        let mut nonces_to_drop: Vec<u64> = dropped_aged_orders
            .iter()
            .map(|o| o.nonce)
            .chain(
                expired_pinned_nonces
                    .into_iter()
                    .filter(|&n| n >= onchain_pending_nonce),
            )
            .collect();
        nonces_to_drop.sort_unstable();
        nonces_to_drop.dedup();
        for nonce in nonces_to_drop.into_iter().rev() {
            let still_pinned_future = self
                .pinned_nonces
                .iter()
                .any(|((s, _, _), &n)| *s == signer && n == nonce);
            if !still_pinned_future {
                self.on_tx_dropped(signer, nonce);
            }
        }

        self.sync_onchain_nonce(signer, onchain_pending_nonce);

        let next_local_nonce = self
            .next_nonce_by_signer
            .get(&signer)
            .copied()
            .unwrap_or(onchain_pending_nonce);

        NonceReconciliationOutcome {
            confirmed_orders,
            dropped_aged_orders,
            remaining_active_orders: self.active_submitted.len(),
            next_local_nonce,
        }
    }

    /// Prunes expired active orders & pinned nonces strictly older than `canonical_head_block`.
    pub fn prune_expired_blocks(&mut self, canonical_head_block: u64) -> usize {
        let before = self.active_submitted.len();
        self.active_submitted
            .retain(|_, o| o.target_block > canonical_head_block);
        self.pinned_nonces
            .retain(|(_, tb, _), _| *tb > canonical_head_block);
        self.block_shared_nonce
            .retain(|(_, tb), _| *tb > canonical_head_block);
        self.in_flight_dispatches
            .retain(|(_, tb, _), _| *tb > canonical_head_block);
        before.saturating_sub(self.active_submitted.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_primitives::Bytes;

    fn make_test_candidate(target_block: u64, seq: u64) -> WaveCandidate {
        WaveCandidate {
            stream_name: "titan-eu".to_string(),
            connection_epoch: 1,
            seq,
            target_block,
            parent_block: target_block.saturating_sub(1),
            head_hash: B256::repeat_byte(0xaa),
            graph_generation: 1,
            execution_epoch: 1,
            logical_replacement_uuid: format!("state-stream:titan-eu:{target_block}"),
            cancel_gen: 0,
            revision: seq,
            wave_index: 1,
            edge_ids: vec!["e1".to_string(), "e2".to_string()],
            executor_address: Address::repeat_byte(0x11),
            profit_token: Address::repeat_byte(0xc0),
            gross_profit_wei: U256::from(10_000_000_000_000_000u128),
            net_profit_wei: U256::from(2_000_000_000_000_000u128),
            coinbase_bid_wei: U256::from(7_000_000_000_000_000u128),
            gas_limit: 300_000,
            max_fee_per_gas_wei: 20_000_000_000,
            max_priority_fee_per_gas_wei: 0,
            nonce: 0,
            calldata: Bytes::from_static(&[0xde, 0xad, 0xbe, 0xef]),
            pinned_venue_versions: vec![("v1".to_string(), 1)],
            shared_state_versions: Vec::new(),
            quote_expiry_ms: 1_800_000_010_000,
            frame_deadline_ms: 1_800_000_005_000,
            received_at_ms: 1_800_000_000_000,
            eval_started_at_ms: 1_800_000_000_001,
        }
    }

    #[test]
    fn c13_missed_block_reconcile_prevents_nonce_drift() {
        let signer = Address::repeat_byte(0x22);
        let mut st = SubmitterOrderState::new();
        st.sync_onchain_nonce(signer, 226);

        let first_block = 26_733_379u64;

        // Simulate 10 consecutive missed blocks starting at pending_nonce = 226:
        // - Blocks 0..=4: confirmed RPC accept (missed inclusion)
        // - Blocks 5..=7: remote_order_unknown (timeout/5xx, missed inclusion)
        // - Blocks 8..=9: non-blocking in-flight allocation before HTTP settles, PLUS late receipt
        //   arriving AFTER head reconciliation!
        for i in 0u64..10 {
            let tb = first_block + i;
            let cand = make_test_candidate(tb, i + 1);
            let allocated = st
                .try_allocate_nonce(signer, &cand, true)
                .expect("allocate nonce for missed block");
            assert_eq!(
                allocated, 226,
                "missed block #{i} (target_block={tb}) MUST allocate exact nonce 226 with 0 drift"
            );

            // Second wave in the same block MUST reuse exact same nonce 226.
            let mut same_block_wave2 = cand.clone();
            same_block_wave2.wave_index = 2;
            let reused = st
                .try_allocate_nonce(signer, &same_block_wave2, true)
                .expect("reuse nonce within same block");
            assert_eq!(reused, 226);

            let wire_uuid = format!("wire-uuid-{tb}");
            let tx_hash = B256::repeat_byte((i as u8).wrapping_add(1));
            if i <= 4 {
                st.record_confirmed_submission(
                    &cand,
                    wire_uuid,
                    0,
                    i + 1,
                    allocated,
                    tx_hash,
                    WaveChannelKind::BuilderBundle,
                );
            } else if i <= 7 {
                st.record_remote_order_unknown(
                    &cand,
                    wire_uuid,
                    0,
                    i + 1,
                    allocated,
                    tx_hash,
                    WaveChannelKind::BuilderBundle,
                );
            }
            // Blocks 8..=9 intentionally leave HTTP in-flight (not yet in `active_submitted`)!

            // Canonical head `tb` arrives with onchain_pending_nonce STILL 226:
            let outcome = st.reconcile_onchain_head(signer, tb, 226);
            assert_eq!(
                outcome.next_local_nonce, 226,
                "reconcile_onchain_head({tb}, 226) must reset next_local_nonce back to 226"
            );
            assert_eq!(outcome.remaining_active_orders, 0);
            assert!(outcome.confirmed_orders.is_empty());
            if i <= 7 {
                assert_eq!(
                    outcome.dropped_aged_orders.len(),
                    1,
                    "missed order at target_block == head_block ({tb}) must be dropped immediately"
                );
                assert_eq!(outcome.dropped_aged_orders[0].nonce, 226);
            }
            assert!(st.in_flight_nonces(signer).is_empty());

            // Late HTTP receipt for an already-mined block (blocks 8..=9) MUST NOT resurrect active order!
            if i >= 8 {
                st.record_confirmed_submission(
                    &cand,
                    format!("late-wire-{tb}"),
                    0,
                    i + 100,
                    allocated,
                    tx_hash,
                    WaveChannelKind::BuilderBundle,
                );
                assert!(
                    st.active_orders().is_empty(),
                    "late receipt for expired block {tb} must not resurrect active_submitted"
                );
            }
        }

        // Block #11 (target_block = first_block + 10) allocates exact nonce 226 and LANDS on-chain!
        let block11 = first_block + 10;
        let cand11 = make_test_candidate(block11, 11);
        let nonce11 = st
            .try_allocate_nonce(signer, &cand11, true)
            .expect("block #11 nonce");
        assert_eq!(nonce11, 226, "block #11 must still receive exact nonce 226");
        st.record_confirmed_submission(
            &cand11,
            format!("wire-uuid-{block11}"),
            0,
            11,
            nonce11,
            B256::repeat_byte(0xbb),
            WaveChannelKind::BuilderBundle,
        );

        // Head `block11` arrives with onchain_pending_nonce advanced to 227!
        let landed = st.reconcile_onchain_head(signer, block11, 227);
        assert_eq!(landed.confirmed_orders.len(), 1);
        assert_eq!(landed.confirmed_orders[0].nonce, 226);
        assert!(landed.dropped_aged_orders.is_empty());
        assert_eq!(landed.remaining_active_orders, 0);
        assert_eq!(landed.next_local_nonce, 227);

        // Block #12 (target_block = first_block + 11) MUST receive exact nonce 227!
        let block12 = first_block + 11;
        let cand12 = make_test_candidate(block12, 12);
        let nonce12 = st
            .try_allocate_nonce(signer, &cand12, true)
            .expect("block #12 nonce");
        assert_eq!(nonce12, 227, "block #12 must advance cleanly to nonce 227");
    }

    #[test]
    fn c13_3_victim_pass_a_and_pass_b_same_stream_share_nonce() {
        let signer = Address::repeat_byte(0x33);
        let mut st = SubmitterOrderState::new();
        st.sync_onchain_nonce(signer, 500);
        let tb = 26_740_001u64;

        let mut pass_a = make_test_candidate(tb, 1);
        pass_a.stream_name = "public-mempool".to_string();
        pass_a.logical_replacement_uuid = format!("victim:public-mempool:deadbeef:base:{tb}");

        let mut pass_b = make_test_candidate(tb, 2);
        pass_b.stream_name = "public-mempool".to_string();
        pass_b.logical_replacement_uuid =
            format!("victim:public-mempool:deadbeef:overlay:titan-eu:{tb}");

        let n_a = st
            .try_allocate_nonce(signer, &pass_a, true)
            .expect("allocate pass A");
        let n_b = st
            .try_allocate_nonce(signer, &pass_b, true)
            .expect("allocate pass B");

        assert_eq!(n_a, 500);
        assert_eq!(
            n_b, 500,
            "Pass B on same stream_name='public-mempool' MUST share exact nonce N (NOT N+1!)"
        );
        assert_eq!(st.next_nonce(signer), Some(501));
    }

    #[test]
    fn c13_3_competing_public_mempool_victims_same_block_share_nonce() {
        let signer = Address::repeat_byte(0x44);
        let mut st = SubmitterOrderState::new();
        st.sync_onchain_nonce(signer, 610);
        let tb = 26_740_010u64;

        let mut tx1 = make_test_candidate(tb, 1);
        tx1.stream_name = "public-mempool".to_string();
        tx1.logical_replacement_uuid = format!("victim:public-mempool:11111111:base:{tb}");

        let mut tx2 = make_test_candidate(tb, 2);
        tx2.stream_name = "public-mempool".to_string();
        tx2.logical_replacement_uuid = format!("victim:public-mempool:22222222:base:{tb}");

        let n1 = st.try_allocate_nonce(signer, &tx1, true).expect("tx1");
        let n2 = st.try_allocate_nonce(signer, &tx2, true).expect("tx2");
        assert_eq!(n1, 610);
        assert_eq!(
            n2, 610,
            "distinct PublicMempool victims targeting same block H MUST share nonce N"
        );

        // If tx2 drops pre-send while tx1 is still pinned, nonce 610 stays pinned for tx1.
        st.on_order_tx_dropped(signer, tb, &tx2.logical_replacement_uuid, n2);
        assert_eq!(st.next_nonce(signer), Some(611));
        assert_eq!(
            st.try_allocate_nonce(signer, &tx1, true)
                .expect("tx1 still pinned"),
            610
        );
    }

    #[test]
    fn c13_3_state_stream_plus_victim_pass_a_and_pass_b_coexist_on_shared_nonce() {
        let signer = Address::repeat_byte(0x55);
        let mut st = SubmitterOrderState::new();
        st.sync_onchain_nonce(signer, 720);
        let tb = 26_740_020u64;

        let mut ss = make_test_candidate(tb, 1);
        ss.stream_name = "titan-eu".to_string();
        ss.logical_replacement_uuid = format!("state-stream:titan-eu:{tb}");

        let mut pass_a = make_test_candidate(tb, 2);
        pass_a.stream_name = "public-mempool".to_string();
        pass_a.logical_replacement_uuid = format!("victim:public-mempool:abcdef01:base:{tb}");

        let mut pass_b = make_test_candidate(tb, 3);
        pass_b.stream_name = "public-mempool".to_string();
        pass_b.logical_replacement_uuid =
            format!("victim:public-mempool:abcdef01:overlay:titan-eu:{tb}");

        let n_ss = st.try_allocate_nonce(signer, &ss, true).expect("ss");
        let n_a = st.try_allocate_nonce(signer, &pass_a, true).expect("pass_a");
        let n_b = st.try_allocate_nonce(signer, &pass_b, true).expect("pass_b");
        assert_eq!(n_ss, 720);
        assert_eq!(n_a, 720);
        assert_eq!(n_b, 720);

        st.record_confirmed_submission(
            &ss,
            "wire-ss".into(),
            0,
            1,
            n_ss,
            B256::repeat_byte(0x01),
            WaveChannelKind::BuilderBundle,
        );
        st.record_confirmed_submission(
            &pass_a,
            "wire-a".into(),
            0,
            2,
            n_a,
            B256::repeat_byte(0x02),
            WaveChannelKind::BuilderBundle,
        );
        st.record_confirmed_submission(
            &pass_b,
            "wire-b".into(),
            0,
            3,
            n_b,
            B256::repeat_byte(0x03),
            WaveChannelKind::BuilderBundle,
        );

        // Zero cross-overwrite: all 3 distinct logical_replacement_uuids coexist cleanly!
        assert_eq!(st.active_orders().len(), 3);
        assert_eq!(
            st.active_order(&ss.logical_replacement_uuid)
                .map(|o| o.nonce),
            Some(720)
        );
        assert_eq!(
            st.active_order(&pass_a.logical_replacement_uuid)
                .map(|o| o.nonce),
            Some(720)
        );
        assert_eq!(
            st.active_order(&pass_b.logical_replacement_uuid)
                .map(|o| o.nonce),
            Some(720)
        );

        // Missed block reconciliation evicts all 3 and cleanly resets next_local_nonce back to 720.
        let miss = st.reconcile_onchain_head(signer, tb, 720);
        assert_eq!(miss.dropped_aged_orders.len(), 3);
        assert_eq!(miss.next_local_nonce, 720);
        assert!(st.active_orders().is_empty());
    }

    #[test]
    fn module_a_arbitrary_distinct_uuids_same_stream_all_share_block_nonce() {
        let streams = [
            "titan-eu",
            "mev-blocker",
            "mev-share",
            "public-mempool",
            "",
        ];
        for (idx, stream_name) in streams.iter().enumerate() {
            let signer = Address::repeat_byte(0x60 + idx as u8);
            let mut st = SubmitterOrderState::new();
            let base_nonce = 800 + (idx as u64) * 10;
            st.sync_onchain_nonce(signer, base_nonce);
            let tb = 26_741_000 + idx as u64;

            // Arbitrary UUID formats with ZERO prefix assumptions (no `victim:` / `overlay:` prefix).
            let mut c1 = make_test_candidate(tb, 1);
            c1.stream_name = (*stream_name).to_string();
            c1.logical_replacement_uuid = format!("arbitrary-alpha-{idx}");

            let mut c2 = make_test_candidate(tb, 2);
            c2.stream_name = (*stream_name).to_string();
            c2.logical_replacement_uuid = format!("completely-unrelated-beta-{idx}");

            let mut c3 = make_test_candidate(tb, 3);
            c3.stream_name = (*stream_name).to_string();
            c3.logical_replacement_uuid = format!("third-random-uuid-{idx}");

            let n1 = st.try_allocate_nonce(signer, &c1, true).expect("c1");
            let n2 = st.try_allocate_nonce(signer, &c2, true).expect("c2");
            let n3 = st.try_allocate_nonce(signer, &c3, true).expect("c3");

            assert_eq!(n1, base_nonce, "stream={stream_name:?} c1");
            assert_eq!(
                n2, base_nonce,
                "stream={stream_name:?} c2 MUST unconditionally share nonce N={base_nonce} (NOT N+1)"
            );
            assert_eq!(
                n3, base_nonce,
                "stream={stream_name:?} c3 MUST unconditionally share nonce N={base_nonce} (NOT N+2)"
            );
            assert_eq!(st.next_nonce(signer), Some(base_nonce + 1));
            assert_eq!(st.in_flight_nonces(signer), vec![base_nonce]);
        }

        // Cross-signer isolation on the exact same target_block: each signer gets its own N.
        let signer_a = Address::repeat_byte(0x71);
        let signer_b = Address::repeat_byte(0x72);
        let mut st = SubmitterOrderState::new();
        st.sync_onchain_nonce(signer_a, 10);
        st.sync_onchain_nonce(signer_b, 99);
        let tb = 26_741_100u64;
        let mut ca = make_test_candidate(tb, 1);
        ca.logical_replacement_uuid = "signer-iso-1".to_string();
        let mut cb = make_test_candidate(tb, 2);
        cb.logical_replacement_uuid = "signer-iso-2".to_string();
        assert_eq!(st.try_allocate_nonce(signer_a, &ca, true).expect("a1"), 10);
        assert_eq!(st.try_allocate_nonce(signer_b, &ca, true).expect("b1"), 99);
        assert_eq!(st.try_allocate_nonce(signer_a, &cb, true).expect("a2"), 10);
        assert_eq!(st.try_allocate_nonce(signer_b, &cb, true).expect("b2"), 99);
    }

    #[test]
    fn module_a_cancel_and_reemit_cancel_gen_suffix_same_block_reuses_exact_nonce() {
        let signer = Address::repeat_byte(0x81);
        let mut st = SubmitterOrderState::new();
        st.sync_onchain_nonce(signer, 900);
        let tb = 26_742_000u64;

        // 1. Confirmed cancel (`remote_unknown = false`) on `titan-eu` -> re-emit `#c1` and `#c2`
        //    on the SAME `(signer, target_block)` MUST get exact nonce 900 (NEVER 901!).
        let uuid_c0 = mev_contracts::format_logical_replacement_uuid("titan-eu", tb, 0);
        let uuid_c1 = mev_contracts::format_logical_replacement_uuid("titan-eu", tb, 1);
        let uuid_c2 = mev_contracts::format_logical_replacement_uuid("titan-eu", tb, 2);
        assert!(uuid_c1.ends_with("#c1"));
        assert!(uuid_c2.ends_with("#c2"));

        let mut w0 = make_test_candidate(tb, 1);
        w0.stream_name = "titan-eu".to_string();
        w0.logical_replacement_uuid = uuid_c0.clone();
        w0.cancel_gen = 0;

        let n0 = st.try_allocate_nonce(signer, &w0, true).expect("w0");
        assert_eq!(n0, 900);
        st.record_confirmed_submission(
            &w0,
            "wire-c0".into(),
            0,
            1,
            n0,
            B256::repeat_byte(0x10),
            WaveChannelKind::BuilderBundle,
        );

        let (gen1, removed0) = st.mark_revoked(&uuid_c0, 1, false);
        assert_eq!(gen1, 1);
        assert!(removed0.is_some());
        assert!(st.active_order(&uuid_c0).is_none());

        let mut w1 = make_test_candidate(tb, 2);
        w1.stream_name = "titan-eu".to_string();
        w1.logical_replacement_uuid = uuid_c1.clone();
        w1.cancel_gen = 1;
        let n1 = st.try_allocate_nonce(signer, &w1, true).expect("w1 #c1");
        assert_eq!(
            n1, 900,
            "re-emitting #c1 after confirmed cancel on same block MUST reuse nonce N=900 (NEVER N+1)"
        );
        st.record_confirmed_submission(
            &w1,
            "wire-c1".into(),
            1,
            2,
            n1,
            B256::repeat_byte(0x11),
            WaveChannelKind::BuilderBundle,
        );

        // 2. R-15 uncertain cancel (`remote_unknown = true`) on `#c1` -> re-emit `#c2` on the
        //    SAME `(signer, target_block)` MUST STILL reuse exact nonce 900 (NEVER 901!).
        let (gen2, kept1) = st.mark_revoked(&uuid_c1, 2, true);
        assert_eq!(gen2, 2);
        assert!(kept1.is_some_and(|o| o.remote_order_unknown));
        assert!(st.active_order(&uuid_c1).is_some_and(|o| o.remote_order_unknown));

        let mut w2 = make_test_candidate(tb, 3);
        w2.stream_name = "titan-eu".to_string();
        w2.logical_replacement_uuid = uuid_c2.clone();
        w2.cancel_gen = 2;
        let n2 = st.try_allocate_nonce(signer, &w2, true).expect("w2 #c2");
        assert_eq!(
            n2, 900,
            "re-emitting #c2 after R-15 uncertain cancel on same block MUST reuse nonce N=900 (NEVER N+1)"
        );
        assert_eq!(st.next_nonce(signer), Some(901));

        // 3. Cancel + explicit `on_order_tx_dropped` on a clean block (no other live candidate) ->
        //    rolls back to N and `#c1` re-allocates exact N!
        let signer2 = Address::repeat_byte(0x82);
        st.sync_onchain_nonce(signer2, 950);
        let tb2 = 26_742_010u64;
        let ms_c0 = mev_contracts::format_logical_replacement_uuid("mev-share", tb2, 0);
        let ms_c1 = mev_contracts::format_logical_replacement_uuid("mev-share", tb2, 1);

        let mut m0 = make_test_candidate(tb2, 1);
        m0.stream_name = "mev-share".to_string();
        m0.logical_replacement_uuid = ms_c0.clone();
        assert_eq!(st.try_allocate_nonce(signer2, &m0, true).expect("m0"), 950);
        st.record_confirmed_submission(
            &m0,
            "wire-ms-0".into(),
            0,
            1,
            950,
            B256::repeat_byte(0x20),
            WaveChannelKind::MevShare,
        );
        st.mark_revoked(&ms_c0, 1, false);
        st.on_order_tx_dropped(signer2, tb2, &ms_c0, 950);
        assert_eq!(st.next_nonce(signer2), Some(950));

        let mut m1 = make_test_candidate(tb2, 2);
        m1.stream_name = "mev-share".to_string();
        m1.logical_replacement_uuid = ms_c1;
        m1.cancel_gen = 1;
        assert_eq!(
            st.try_allocate_nonce(signer2, &m1, true).expect("m1 #c1"),
            950,
            "re-emitting #c1 after cancel + drop on same block MUST allocate exact N=950"
        );
    }

    #[test]
    fn module_a_on_order_tx_dropped_preserves_shared_nonce_until_last_pin_drops() {
        let signer = Address::repeat_byte(0x83);
        let mut st = SubmitterOrderState::new();
        st.sync_onchain_nonce(signer, 1000);
        let tb = 26_743_000u64;

        let mut a = make_test_candidate(tb, 1);
        a.stream_name = "mev-blocker".to_string();
        a.logical_replacement_uuid = "blocker-order-a".to_string();

        let mut b = make_test_candidate(tb, 2);
        b.stream_name = "mev-blocker".to_string();
        b.logical_replacement_uuid = "blocker-order-b".to_string();

        let mut c = make_test_candidate(tb, 3);
        c.stream_name = "mev-blocker".to_string();
        c.logical_replacement_uuid = "blocker-order-c".to_string();

        assert_eq!(st.try_allocate_nonce(signer, &a, true).expect("a"), 1000);
        assert_eq!(st.try_allocate_nonce(signer, &b, true).expect("b"), 1000);

        // Dropping `a` while `b` is still pinned MUST NOT release shared nonce 1000!
        st.on_order_tx_dropped(signer, tb, &a.logical_replacement_uuid, 1000);
        assert_eq!(st.next_nonce(signer), Some(1001));
        assert_eq!(st.in_flight_nonces(signer), vec![1000]);
        assert_eq!(st.try_allocate_nonce(signer, &c, true).expect("c"), 1000);

        // Dropping `b` still leaves `c` pinned -> nonce 1000 stays protected.
        st.on_order_tx_dropped(signer, tb, &b.logical_replacement_uuid, 1000);
        assert_eq!(st.next_nonce(signer), Some(1001));
        assert_eq!(st.in_flight_nonces(signer), vec![1000]);

        // Dropping the last pinned candidate `c` cleanly rolls `next_nonce` back to 1000.
        st.on_order_tx_dropped(signer, tb, &c.logical_replacement_uuid, 1000);
        assert_eq!(st.next_nonce(signer), Some(1000));
        assert!(st.in_flight_nonces(signer).is_empty());
    }

    #[test]
    fn module_a_explicit_nonce_preserved_and_multi_block_advancement_clean() {
        let signer = Address::repeat_byte(0x84);
        let mut st = SubmitterOrderState::new();
        st.sync_onchain_nonce(signer, 1100);
        let tb1 = 26_744_000u64;
        let tb2 = tb1 + 1;
        let tb3 = tb1 + 2;

        // 1. Explicit candidate.nonce > 0 does NOT reuse or clobber block_shared_nonce.
        let mut auto1 = make_test_candidate(tb1, 1);
        auto1.logical_replacement_uuid = "auto-tb1-a".to_string();
        auto1.nonce = 0;
        assert_eq!(st.try_allocate_nonce(signer, &auto1, true).expect("auto1"), 1100);

        let mut explicit = make_test_candidate(tb1, 2);
        explicit.logical_replacement_uuid = "explicit-tb1".to_string();
        explicit.nonce = 1105;
        assert_eq!(
            st.try_allocate_nonce(signer, &explicit, true)
                .expect("explicit"),
            1105,
            "explicit candidate.nonce > 0 must preserve explicit nonce behavior"
        );

        let mut auto2 = make_test_candidate(tb1, 3);
        auto2.logical_replacement_uuid = "auto-tb1-b".to_string();
        auto2.nonce = 0;
        assert_eq!(
            st.try_allocate_nonce(signer, &auto2, true).expect("auto2"),
            1100,
            "auto-nonce on tb1 must continue sharing block_shared_nonce 1100"
        );

        // 2. Multi-block advancement after on-chain confirmation via reconcile_onchain_head.
        let mut st2 = SubmitterOrderState::new();
        st2.sync_onchain_nonce(signer, 1200);

        let mut b1_a = make_test_candidate(tb1, 1);
        b1_a.stream_name = "titan-eu".to_string();
        b1_a.logical_replacement_uuid = "tb1-titan-1".to_string();
        let mut b1_b = make_test_candidate(tb1, 2);
        b1_b.stream_name = "titan-eu".to_string();
        b1_b.logical_replacement_uuid = "tb1-titan-2".to_string();

        assert_eq!(st2.try_allocate_nonce(signer, &b1_a, true).expect("b1_a"), 1200);
        assert_eq!(st2.try_allocate_nonce(signer, &b1_b, true).expect("b1_b"), 1200);
        st2.record_confirmed_submission(
            &b1_a,
            "wire-b1-a".into(),
            0,
            1,
            1200,
            B256::repeat_byte(0x31),
            WaveChannelKind::BuilderBundle,
        );
        st2.record_confirmed_submission(
            &b1_b,
            "wire-b1-b".into(),
            0,
            2,
            1200,
            B256::repeat_byte(0x32),
            WaveChannelKind::BuilderBundle,
        );

        // Block tb1 confirms on-chain -> pending nonce advances from 1200 to 1201.
        let rec1 = st2.reconcile_onchain_head(signer, tb1, 1201);
        assert_eq!(rec1.confirmed_orders.len(), 2);
        assert!(rec1.dropped_aged_orders.is_empty());
        assert_eq!(rec1.next_local_nonce, 1201);

        // Block tb2 cleanly allocates N+1 = 1201 (and shares 1201 across all tb2 candidates).
        let mut b2_a = make_test_candidate(tb2, 3);
        b2_a.stream_name = "mev-share".to_string();
        b2_a.logical_replacement_uuid = "tb2-share-1".to_string();
        let mut b2_b = make_test_candidate(tb2, 4);
        b2_b.stream_name = "mev-share".to_string();
        b2_b.logical_replacement_uuid = "tb2-share-2".to_string();
        assert_eq!(st2.try_allocate_nonce(signer, &b2_a, true).expect("b2_a"), 1201);
        assert_eq!(st2.try_allocate_nonce(signer, &b2_b, true).expect("b2_b"), 1201);

        // Direct on_tx_confirmed(1201) + next target block tb3 cleanly advances to N+2 = 1202.
        st2.on_tx_confirmed(signer, 1201);
        let mut b3 = make_test_candidate(tb3, 5);
        b3.stream_name = "mev-blocker".to_string();
        b3.logical_replacement_uuid = "tb3-blocker-1".to_string();
        assert_eq!(st2.try_allocate_nonce(signer, &b3, true).expect("b3"), 1202);
    }
}
