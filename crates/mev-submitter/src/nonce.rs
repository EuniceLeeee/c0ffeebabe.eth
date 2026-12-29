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
    }

    /// Records definite pre-send abort or confirmed rejection of `nonce` for `signer` (`P0-13`).
    ///
    /// Preserves R-15 safety: if any active order with `nonce` is marked `remote_order_unknown`,
    /// the nonce is NOT recycled! Otherwise cleanly rolls back the top nonce or queues it for
    /// gap-filling reuse so rejected candidates never permanently leak nonces.
    pub fn on_tx_dropped(&mut self, signer: Address, nonce: u64) {
        // R-15: NEVER release a nonce held by an active confirmed or uncertain remote order!
        let still_held_active = self
            .active_submitted
            .values()
            .any(|o| o.nonce == nonce);
        if still_held_active {
            return;
        }

        if let Some(in_flight) = self.in_flight_nonces_by_signer.get_mut(&signer) {
            in_flight.remove(&nonce);
        }
        self.pinned_nonces
            .retain(|(s, _, _), n| !(*s == signer && *n == nonce));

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
                    remote_order_unknown: true,
                    pinned_venue_versions: pinned_venues,
                    shared_state_versions: shared_versions,
                },
            );
        }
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
}
