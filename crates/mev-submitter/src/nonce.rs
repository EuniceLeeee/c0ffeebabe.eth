//! Per-account nonce allocator, `cancel_gen` tracking, and R-15 `active_submitted` order
//! state machine preserving `remote_order_unknown` across HTTP/Wave-2 timeouts (`#![forbid(unsafe_code)]`).

#![forbid(unsafe_code)]

use std::collections::BTreeMap;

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

/// Deterministic nonce & replacement-slot coordinator (`#![forbid(unsafe_code)]`).
#[derive(Debug, Default)]
pub struct SubmitterOrderState {
    /// On-chain confirmed/pending baseline nonce per signer address.
    next_nonce_by_signer: BTreeMap<Address, u64>,
    /// Pinned nonce per `(signer, target_block, logical_replacement_uuid)` so Wave 2 replacement
    /// reuses the EXACT same nonce and can NEVER double-execute on-chain.
    pinned_nonces: BTreeMap<(Address, u64, String), u64>,
    /// Monotonic `cancel_gen` per `logical_replacement_uuid`.
    cancel_gen_by_logical: BTreeMap<String, u32>,
    /// Highest cancelled revision per `logical_replacement_uuid` so late pre-cancel waves fail closed.
    cancelled_floor_revision: BTreeMap<String, u64>,
    /// Monotonic local revision counter.
    next_revision: u64,
    /// Active submitted orders keyed by `logical_replacement_uuid`.
    active_submitted: BTreeMap<String, ActiveSubmittedOrder>,
}

impl SubmitterOrderState {
    pub fn new() -> Self {
        Self::default()
    }

    /// Synchronizes the known on-chain pending nonce for `signer` (never moves backwards unless forced).
    pub fn sync_onchain_nonce(&mut self, signer: Address, onchain_pending_nonce: u64) {
        let entry = self.next_nonce_by_signer.entry(signer).or_insert(0);
        if onchain_pending_nonce > *entry {
            *entry = onchain_pending_nonce;
        }
    }

    /// Forces an exact on-chain nonce baseline (e.g. after reorg/startup reset).
    pub fn set_onchain_nonce(&mut self, signer: Address, nonce: u64) {
        self.next_nonce_by_signer.insert(signer, nonce);
    }

    /// Allocates or reuses the exact nonce for `(signer, candidate.target_block, candidate.logical_replacement_uuid)`.
    ///
    /// - If a nonce is already pinned for this `(signer, target_block, logical_replacement_uuid)` (e.g. Wave 2
    ///   replacement), returns the SAME nonce so both waves compete on the same nonce and cannot double-execute.
    /// - Otherwise uses `candidate.nonce` if non-zero and `>= baseline`, or allocates monotonically from baseline.
    pub fn allocate_nonce(&mut self, signer: Address, candidate: &WaveCandidate) -> u64 {
        let key = (
            signer,
            candidate.target_block,
            candidate.logical_replacement_uuid.clone(),
        );
        if let Some(&pinned) = self.pinned_nonces.get(&key) {
            return pinned;
        }
        let next = self.next_nonce_by_signer.entry(signer).or_insert(0);
        let chosen = if candidate.nonce >= *next {
            candidate.nonce
        } else {
            *next
        };
        *next = chosen.saturating_add(1);
        self.pinned_nonces.insert(key, chosen);
        chosen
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

impl SubmitterOrderState {

    pub fn active_order(&self, logical_replacement_uuid: &str) -> Option<&ActiveSubmittedOrder> {
        self.active_submitted.get(logical_replacement_uuid)
    }

    pub fn active_orders(&self) -> Vec<ActiveSubmittedOrder> {
        self.active_submitted.values().cloned().collect()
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
