# Port rules

Behavior the port must keep exactly, learned from corrections. Every agent prompt rust-anything writes includes these rules. Edit them by hand, or add one with `rust-anything rules --add`.

- [R-01] Construct a single read-only ReplayContext once at entrypoint startup; empty journal stays empty and NEVER falls back to shared live snapshots.
- [R-02] Never re-introduce legacy DFS fallback or covers_all_hubs 11ms rebuilds; long-tail tokens must use lossless OwnedSparse closure.
- [R-03] Use process-wide singleton shared_hot_pool and shared_bulk_pool; BULK_POOL must yield whenever HOT_IN_FLIGHT > 0 and release MDBX RO transactions between chunks.
- [R-04] Preserve exact 4-hop ERC-4626 allow_protocol_repeats semantics and align R2 probe fee_recipient with dep_digest so reward_beneficiary never busts witness cache.
- [R-05] ExecFact is the sole authority for negative cache eligibility: zero_out, halt, and timed_out NEVER enter SimRejectCache, and timed_out always takes precedence over not_run.
- [R-06] Witness cache hits must preserve complete touched_accounts so downstream shared-state dependency tracking never develops blind spots.
- [R-07] Missing shared-state dependency addresses must use a 0-sentinel version during quote validation so first-write mutations are never missed.
- [R-08] Validate quote dependencies strictly against the union of (pinnedVenueVersions, sharedStateVersions) for edges actually used by the winning wave, never the whole-frame union.
- [R-09] Maintain monotonic venueQuoteVersion and sharedStateVersions in Rust: identical-content keepalives do not increment, price changes increment, and withdraw/disconnect invalidates immediately.
- [R-10] Enforce atomic block cut-over lifecycle with monotonic execution_epoch and self_heal_epoch so stale heads or old-block results can never commit into a newer block.
- [R-11] Resolve canonical Bombora/Titan builder coinbase per stream in offline and replay modes; never fall back to 0x0 DefaultCoinbase.
- [R-12] Strictly isolate base_r2_overrides (containing R2 BatchProbe harness bytecode) from base_r3a_overrides (real EOA zero code plus real executor bytecode).
- [R-13] Populate standby_edge_ids exclusively with genuinely dormant PropAMM edges added post-expansion and never suppress healthy base public pools (e.g. POOL_U1); include suppressed_ever_priced_diff in effective_disabled.
- [R-14] Guard Bucket B OverlayStore publication inside critical section checking witness_epoch, cancel flag, context_epoch, and live connection/withdraw state, with secondary read-side validation.
- [R-15] Preserve active submitted orders union across remoteOrderUnknown HTTP/Wave-2 timeouts and always stamp real revision/cancelGen when updating active_submitted.
- [R-16] Flush RFC 6455 Pong immediately on TLS wss:// Ping without resetting the business quote watchdog; watchdog_timeout_ms=0 disables watchdog.
- [R-17] Enforce dual-pool bounded async JournalActor with 32 MiB rotation, 0600 permissions, fail-closed write fault handling, outer-queue drop accounting, and strict recorder_close truth table.
- [R-18] Obey global lock ordering (r2_probes < standby < single_leg < topology < edge_slot_map < slot_to_edge_id < joint_session) and release graph locks before acquiring joint_session.read(); prefer lock-free ArcSwap<BlockSnapshot>.
- [R-19] Match external verifier schemas exactly (including '[searcher/state-stream] ' prefix, latency.py outcome taxonomy, and all C08 6/6 identity fields) enforced by Stage 7A 10s CI.
- [R-20] Never place infinite loop {} workers inside Rayon par_iter pools (causes LIFO stack pinning); dispatch one task per frame via single-frame spawn.
- [R-21] Thread CompactJointOverlaySlices::cancel_flag directly into LocalClosureCollector::check_deadline() so preempted frames abort in < 0.5 ms.
- [R-22] When BULK_POOL self-heal downgrades or disables stale high-spread edges, recompute FrozenClosureTable upper bounds under session_arc.read() and atomically swap the pointer in ~100 ns.
- [R-23] Classify Reth stale_tip cut-over errors as preempted/deadline_or_aborted, never as r2_infra_error.
- [D1-F] (Replaces R-24) Capacity & Depth Zero-Influence Invariant: remove ALL single-sided capacity, two-sided capacity, depth_score, capacity * spread, and bucket/global depth quotas from econ_rules.rs, unified/selector.rs, and closure.rs (including small-seat configs and injected incumbents); rank R3a seats strictly by valid incumbent #1 + pure-spread short-hop floors + merged pure-spread order while keeping real quotes, executable amounts, funding, repayment, balance, and settlement safety checks 100% intact.
- [R-25] Maintain a real two-block H -> H+1 incremental L0 pricing + dynamic forceRefreshKeys end-to-end test proving drifted zero-log edges (e.g. 0x48c89491 UniV4) re-price on H+1 without polluting L0 continuationIdentity.
- [R-26] Never execute synchronous CPU-heavy compilation, block snapshot construction, or MDBX reads on Tokio I/O threads; offload to HOT_POOL/BULK_POOL to keep Ping->Pong < 5 ms and prevent SERVO timeouts.
- [R-27] Preserve CycleTemplateCache single-flight deduplication and chunked BULK_POOL prewarm so block-boundary frame bursts never stampede HOT_POOL with duplicate cold dynamic ABI compilations.
- [R-28] Split ArcSwap<BlockSnapshot> into immutable cross-block zero-copy Arc<StaticTopology> (~178k edges) plus background-built incremental Arc<QuoteOverlay> swapped atomically (< 20 ms); never deep-copy full topology per block.
- [R-29] Enforce HOT_POOL tiered admission (HighPriority for State-Stream/MEV-Share/SERVO; bounded try-acquire semaphore dropping stale pending txs for BestEffortMempool) and restrict MDBX RO short transactions exclusively to fixed HOT_POOL/BULK_POOL threads (Tokio/Journal/SQLite forbidden from touching MdbxEnv).
- [E-01] Enforce strict 1-Crate-1-Author file ownership per Wave with zero overlapping write paths; no unowned file edits and no dual writes.
- [E-02] Freeze all cross-crate structs, traits, error enums, and non-Option critical config switches in mev-contracts first; authors never privately mutate mev-contracts or add silent defaults.
- [E-03] Code authors work exclusively in isolated git worktrees / workspace:share branches and commit locally; read-only verifiers/monitors use workspace:inherit; @integrator-2 merges serially.
- [E-04] Apply /rust-anything strictly to I/O-free pure deterministic TS exports with thin zero-logic adapter.ts, mandatory --pin-clock + real Stage 0 inputs, and zero-JSON typed core.rs merged into workspace crates (never ship napi/serde_json::Value glue on hot paths).
- [E-05] Run Stage 7A 10-second real-tool CI (real latency.py, real C08, ABBA deadlock test, dual-stream no-Rayon-pinning test, stale_tip test, zero SystemTime::now() check) as a mandatory exit gate on every Wave R0-B..R5.
- [E-06] Enforce the Astra 6.3 / Codex 2-round counter-review circuit breaker: read-only sandbox with < /dev/null, 30s thread.started watchdog, pre/post SHA-256 READONLY_GUARD_PASS, Coordinator independent triage + user approval before edits, hard cap 2 rounds.
- [E-07] Always export PATH="$HOME/.cargo/bin:$PATH", run strictly as non-root user eunice (never sudo/uid=0), and clean temporary build/replay intermediates at every Wave exit keeping root filesystem >= 15G free.
