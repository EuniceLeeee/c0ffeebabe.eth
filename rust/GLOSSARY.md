# Canonical Cross-Swarm Glossary (`TS -> Rust` Naming Dictionary)

Authoritative naming dictionary aligned with `crates/mev-contracts` (Wave R0-B), the 9-crate workspace, the 7 migrated pure-Rust shared bases, and Stage 0–7 external verifier schemas (`latency.py`, `C08`, `gap-report-v2.json`, `wide-cap-2000-recall.json`).

> **Rule (`E-02`)**: Every author MUST use these exact crate, module, trait, struct, enum, and wire-field names. Do NOT invent synonym types or silently change JSON/log/SQLite field spellings consumed by external tools.

---

## 1. Workspace Crates (9-Crate Architecture)

| Crate | Path | Responsibility | Migrated Pure-Rust Base |
|---|---|---|---|
| `mev-contracts` | `crates/mev-contracts` | Frozen cross-crate types, Live-First I/O traits (`BlockFeed`, `OrderflowFeed`, `WaveSink`, `TelemetryAndJournal`), `RuntimeClock`, `StaticTopology`/`QuoteOverlay`/`BlockSnapshot`, `HotPoolTier`, `LiveSafetyConfig`, `EntryMode`, `RunDirContract` | Extracted contracts from `state_stream_contracts.rs` |
| `mev-revm` | `crates/mev-revm` | In-process MDBX REVM engine, singleton `HOT_POOL` + `BULK_POOL` with `HotPoolTier` & MDBX fixed-thread-slot guards, `ExecFact`, witness/reject caches, R2 receipt decoder | `revm_core.rs`, `inproc_revm.rs`, `state_db.rs`, `exec_facts.rs`, `r2_receipt_decode.rs` |
| `mev-selector-vm` | `crates/mev-selector-vm` | 177-family declarative JSON selector interpreter (`alloy-dyn-abi` + `alloy-json-abi`), RequestProgram IR, call-tree pool folding, `l1FamilyFingerprint` & `identity` | New pure-Rust crate (Wave R1) |
| `mev-botvm` | `crates/mev-botvm` | BotVM static lowering, BotVM v4 dynamic compiler, `runtime-amount-program`, `amount-rounding`, execution optimizer, unified `RouteCompiler`, 6-dim `CycleTemplateCache` (Single-Flight) | New pure-Rust crate (Wave R3) |
| `mev-graph-enum` | `crates/mev-graph-enum` | Unified lossless 2–6 hop enumeration kernel (`closure` + `joint_dfs` merged: `CsrAdj`, `bloom + TokenAdjOverride`, `FrozenClosureTable`, `cancel_flag`), economic rules, 28-seat ranking, whale grids, revert ABI | `closure.rs`, `joint_dfs.rs`, `econ_rules.rs`, `deadline_grid_abi.rs` |
| `mev-core` | `crates/mev-core` | Core `SearcherCore` orchestration: `ready`, `touch`, `pricing` (L0 `effective-mid` + `price-continuation`), `r2_overlay` (`hot_pipeline`, `OverlayStore`, `SingleLegSelfHealer`), `accept`, `sizing`, `settlement` (`0x16`/`0x17`), `telemetry` (`JournalActor`, `FlightRecorder`, `rusqlite` `index.sqlite`, `gap-report`) | `hot_pipeline.rs`, `state_stream_journal.rs`, `flight_recorder.rs` |
| `mev-streams` | `crates/mev-streams` | Tokio WS/TLS/SSE networking (`Ping->Pong`, backoff, Latest-Wins, single-frame Rayon dispatch), `block_feed` (`LiveBlockFeed` Beacon SSE + `newHeads`, `ReplayBlockFeed`, `AcceptBlockFeed`), `orderflow` (6 live streams + `ReplayOrderflowFeed` `sequential`/`wall-1x`) | `ws_stream.rs` (stripped of `on_compile_cold_routes`), `state_stream_codec.rs`, `state_stream_contracts.rs` |
| `mev-submitter` | `crates/mev-submitter` | Native EIP-1559 signer, Keccak primitives, unified 4-channel `WaveSink` (`LiveWaveSink` + `DryRunWaveSink` for Builder Bundle / MEV-Share / MEV-Blocker / SERVO), nonce pool, `revoke_or_replace`, Stage 6.5 capital safety guards | `fast_sign.rs`, `keccak.rs` |
| `mev-bin` | `crates/mev-bin` | Single binary `mev-searcher`, unconditional `mimalloc::MiMalloc` global allocator, `clap` CLI (`live \| replay \| accept`), ordered 5-step `SIGTERM` shutdown | New pure-Rust binary (Wave R0-B) |

---

## 2. Live-First Core Contracts (`crates/mev-contracts`)

| TypeScript / Blueprint Concept | Canonical Rust Name | Crate / Module | Notes & Invariants |
|---|---|---|---|
| Entry mode (`live`, `replay`, `accept`) | `EntryMode` (`Live`, `Replay`, `Accept`) | `mev-contracts` | Synchronized 3-entrypoint enum (ADR-002) |
| Injected wall/virtual/wall-1x clock | `RuntimeClock` trait (`SystemClock`, `VirtualClock`, `RebasedWall1xClock`) | `mev-contracts` | Mandatory injected dependency; raw `SystemTime::now()` banned in core crates (ADR-008) |
| Immutable cross-block topology (~178k edges) | `StaticTopology` (`Arc<StaticTopology>`) | `mev-contracts` | Zero-copy reused across blocks (`R-28`); never deep-cloned per block |
| Per-block incremental quote overlay | `QuoteOverlay` (`Arc<QuoteOverlay>`) | `mev-contracts` | Built on `BULK_POOL`; carries L0 + R2 + self-heal quotes, `execution_epoch`, `self_heal_epoch` |
| Lock-free block state authority | `BlockSnapshot` behind `ArcSwap<BlockSnapshot>` | `mev-contracts` | Combines `Arc<StaticTopology>` + `Arc<QuoteOverlay>` + block header metadata (ADR-006) |
| Block head / reorg / pricing event stream | `BlockFeed` trait + `BlockEvent` (`NewHead`, `Reorg`, `PricingReady`, `EndOfStream`) | `mev-contracts` | Implemented by `LiveBlockFeed`, `ReplayBlockFeed`, `AcceptBlockFeed` |
| 6-stream orderflow ingress trait | `OrderflowFeed` trait + `OrderflowEvent` + `OrderflowStreamKind` (`StateStream`, `PublicMempool`, `MevBlocker`, `Servo`, `MevShare`, `Claim`) | `mev-contracts` | Carries `HotPoolTier`, `received_at_ms` from `RuntimeClock`, cancellation/backpressure |
| `HOT_POOL` priority admission class | `HotPoolTier` (`HighPriority`, `BestEffortMempool`) | `mev-contracts` / `mev-revm` | `HighPriority`: State-Stream / MEV-Share / SERVO; `BestEffortMempool`: bounded `try_acquire` semaphore dropping stale pending txs (`R-29`) |
| Terminal wave sink (sign/validate/send/revoke) | `WaveSink` trait (`LiveWaveSink`, `DryRunWaveSink`) | `mev-contracts` / `mev-submitter` | Runs `validate_quote_dependencies()`, real `fast_sign` (stamping `first_wave_ready_at_ms` post-sign even in dry-run), returns `WaveDisposition`, exposes `revoke_or_replace(RevokeOrReplaceRequest)` (ADR-008) |
| Single-owner terminal frame outcome | `WaveDisposition` | `mev-contracts` | Sole owner permitted to emit `frame_lifecycle` (eliminates `onWaveDisposition` race) |
| Bundle cancel / replace request | `RevokeOrReplaceRequest` | `mev-contracts` | Carries `replacement_uuid`, `revision`, `cancel_gen`, `remote_order_unknown` tracking (`R-15`) |
| Unified telemetry & persistence sink | `TelemetryAndJournal` trait | `mev-contracts` / `mev-core` | Single output authority for `live.log`, `state-stream-frames*.jsonl`, `orderflow-journal/`, `flight-recorder/index.sqlite`, `routes.jsonl`, `*-shadow.jsonl` |
| Run directory & SIGTERM contract | `RunDirContract` | `mev-contracts` | Explicitly scopes the 8 searcher-owned artifact families and 5-step `SIGTERM` shutdown order (ADR-009) |
| Live capital-safety configuration | `LiveSafetyConfig` | `mev-contracts` | Zero silent defaults: all critical safety switches are required non-`Option` fields (`E-02`) |
| Live safety guard functions | `validate_live_envelope`, `assert_pending_bounded_live_session`, `assert_coinbase_tipper_deployed`, `standing_position_safety` | `mev-submitter` | Stage 6.5.1 fail-closed capital guards |
| Signer identity (replaces `ethers.Wallet \| VoidSigner`) | `ExecutionSigner` (`Live(SecretKey)`, `DryRunReadOnly(Address)`) | `mev-submitter` | Rejects live broadcast unless `Live` variant is explicitly supplied |

---

## 3. Domain & Pipeline Concepts (`TS -> Rust` Exact Mapping)

| TypeScript Term / File Concept | Canonical Rust Type / Symbol | Crate | Semantic Notes |
|---|---|---|---|
| `sql-live-input.json` edge record | `ReadyEdgeSpec` / `StaticTopology` | `mev-contracts` / `mev-core::ready` | ~178,495 edges; carries `edge_id`, `token_in`, `token_out`, `pool_address`, `instance_key`, `state_resource_key`, `resources`, `conflict_resources`, `standby_edge_keys`, `verified_call_targets`, `funding_tokens` |
| `l1FamilyFingerprint` | `l1_family_fingerprint: String` (SHA-256 hex) | `mev-selector-vm` / `mev-core` | Must match `release.json` & seg-0 `policy` 100% SHA-256 exact |
| `semanticDigest` / `programHash` | `semantic_digest: [u8; 32]`, `program_hash: [u8; 32]` | `mev-selector-vm` | Computed via `sha2::Sha256` matching `program-bindings-cache.json` |
| `AdapterRequestProgram` IR | `RequestProgram` / `RequestStep` | `mev-selector-vm` | Pure declarative execution/quote step IR for all 177 selector families |
| `call-tree-pool-folding` | `fold_call_tree_pools` | `mev-selector-vm` | Pure deterministic call-tree pool extraction |
| `TouchBindings` / `ClaimTouchBindings` | `TouchIndex` (`direct_pools`, `direct_public_legs`, `fallback_managers`, `passive_state_keys`, `claim_touch_bindings`) | `mev-core::touch` | Consumes 177 `touched.json` + raw block logs |
| `effective-mid` L0 quote | `BaseEdgeQuote` (`amount_in_raw: U256`, `amount_out_raw: U256`) | `mev-core::pricing` | Partial-fill `< 99%` filter + exact rational `token_to_weth_ratios: (U256, U256)` |
| `price-continuation/delta-*.bin` | `PriceContinuationDelta` / `continuation_identity` | `mev-core::pricing` | Dynamic `force_refresh_keys` (cap 2,048) must NEVER pollute `continuation_identity` (`R-25`) |
| `pinned-reth-quote-backend` | `PinnedBlockStateReader` / `MdbxStateDb` | `mev-revm` | Pinned block hash/number reads; supports both live MDBX and R0-A+ offline state fixture |
| `ExecFact` (`exec_facts.rs`) | `ExecFact` (`Ok`, `Revert`, `ZeroOut`, `Halt`, `TimedOut`, `NotRun`, `Preempted`) | `mev-revm` | Sole gatekeeper for `SimRejectCache`; `ZeroOut`/`Halt`/`TimedOut` never negatively cached; `TimedOut > NotRun`; `stale_tip:` maps to `Preempted` (`R-05`, `R-23`) |
| R2 Witness & Negative Caches | `WitnessCache`, `SimRejectCache` | `mev-revm` / `mev-core` | Witness hits preserve full `touched_accounts` (`R-06`); `fee_recipient` aligned with `dep_digest` (`R-04`) |
| R2 vs R3a EVM state overrides | `base_r2_overrides` vs `base_r3a_overrides` | `mev-core::r2_overlay` | Strict separation: R2 BatchProbe owner bytecode MUST NEVER leak into R3a (`R-12`) |
| State-Stream venue/shared versions | `QuoteVersionTracker`, `QuoteDependencySet`, `ActiveVenueVersion`, `ActiveSharedContractVersion`, `QuoteDependencyInvalidReason` | `mev-streams::state_stream_codec` | `0`-sentinel for missing shared-state addresses (`R-07`); per-wave used-edge union (`R-08`); monotonic versions (`R-09`) |
| Bucket B cross-stream quote store | `OverlayStore` (`publish_overlay_guarded`, `FreshOverlayOut`) | `mev-core::r2_overlay` | Critical-section guard on `witness_epoch` + `cancel` + `context_epoch` + live/withdraw state (`R-14`) |
| Intra-block single-leg self-healer | `SingleLegSelfHealer`, `ForceRefreshSnapshot` | `mev-core::r2_overlay` | Produces block-local passive refreshes, `self_heal_disabled`, and bounded `force_refresh_keys` (cap 2,048) |
| Unified enumeration table | `EnumTable` / `CsrAdj` / `TokenAdjOverride` / `FrozenClosureTable` | `mev-graph-enum` | Merges `closure.rs` + `joint_dfs.rs` (`OwnedSparse` for long-tail, `R-02`; `cancel_flag` `< 0.5 ms`, `R-21`; `BULK_POOL` `session_arc.read()` bound refresh, `R-22`) |
| 28-seat R3a candidate prep | `EnumeratedCycleCandidate`, `RankedCycleCandidate`, `PreparedR3aSeatSelection`, `FinalizedR3aSeats` | `mev-graph-enum::econ_rules` | Two-sided min-capacity ranking (`R-24`) |
| BotVM bytecode lowering & compiler | `BotVmStaticLowering`, `BotVmV4DynamicCompiler`, `RuntimeAmountProgram`, `CycleTemplateCache` | `mev-botvm` | 6-dimensional template cache key + Single-Flight (`R-27`); dynamic RFQ never enters static cache |
| R3a two-stage + whale grid sizer | `SizingEngine` | `mev-core::sizing` | Coarse + fine + >64 WETH whale grid via in-process REVM, ranked by realized net profit wei |
| `0x16` disjoint multi-cycle packer | `MultiCyclePackConfig`, `PackableCycleCandidate`, `SelectedMultiCyclePack`, `PackedSimulationEvaluation` | `mev-graph-enum::econ_rules` / `mev-core::settlement` | Conflict resource check + Gate 2 fallback |
| `0x17` coinbase bribe & settlement | `SettlementPlan` (`coinbase_bid_wei`, `expected_net_profit_wei`, `base_gas_cost_wei`, `next_base_fee`) | `mev-core::settlement` | Single shared settlement kernel across all 6 streams; canonical Bombora/Titan coinbase (`R-11`) |
| Single-owner async JSONL journal | `JournalActor` (`state_stream_journal.rs`) | `mev-core::telemetry` | Dual-pool bounded queue, 32 MiB rotation, `0600` mode, 4 fail-closed write fault tests, close-marker truth table (`R-17`) |
| Flight recorder & SQLite index | `FlightRecorderCore`, `FlightRecorderHandle`, `StageId`, `SourceKind`, `StallCode` | `mev-core::telemetry` | Writes `flight-recorder/index.sqlite` via bundled `rusqlite` |
| Replay isolation context | `ReplayContext` (`Sequential`, `Wall1x`, `EventOverlap`) | `mev-core` / `mev-streams` | Constructed once at startup; empty journal stays empty, never falls back to shared live snapshots (`R-01`) |

---

## 4. External Verifier Wire & Log Schema Invariants (Immutable JSON / Log Spellings)

External tools (`latency.py`, `C08`, `gap-report-v2`, `wide-cap-2000-recall`) parse **exact camelCase JSON keys and log prefixes**. Use `#[serde(rename = "...")]` on Rust `snake_case` structs so on-disk artifacts remain 100% byte-compatible:

| Consumer Tool | Artifact | Exact Required Prefix / Field Names (DO NOT RENAME) |
|---|---|---|
| `latency.py` | `live.log` | Line prefix `[searcher/state-stream] `; `r2Cap=0`; exact outcome strings (never unmapped `no_profitable_opportunity`); `unclassified=0`, `bad_record=0`, `missing_r2cap=0` (`R-19`) |
| `C08` (`abc-journal`) | `state-stream-frames*.jsonl` seg-0 `policy` | 6/6 identity fields: `releaseCommit`, `l0PricingKernelId`, `l1FamilyFingerprint`, `runtimeInputEdgeSha256`, `botvmAddress`, `botvmCodeHash` |
| `C08` (`abc-live` / `abc-perf`) | `state-stream-frames*.jsonl` lifecycle & close | Merged profitable lifecycle fields: `recordingFacts` (`r2Quotes`, `enumTable`, `enumCandidates`, `cycleExecutions`, `winningWave`), `isHotFrame`, `evalStartedAtMs`, `enumBreakdown.usedFrozenClosure`, `r2WitnessFunnel`, `firstWaveReadyAtMs`, `callbackEmitToTsEnterMs`, `winningWave`; terminal record `recorder_close` with `clean: true` |
| `C08` / `Replay` | `orderflow-journal-close-receipt.json` | `clean: true`, `flushErrors: 0`, `droppedByOverflow: 0`, `recordsQueued === recordsWritten` |
| `C08` / `gap-report-v2` | `flight-recorder/index.sqlite` | Tables & stage codes matching `StageId` (`S0`, `S4`, `S5`, `S9`, `L08`) |
| `gap-report-v2` | `gap-report-v2.json` | `schema: "live-run-gap-report/v2"`, `sourceMode: "flight-recorder"`, `pricedAddressSource: "flight-recorder"`, `traceFailedBlocks: []`, `directionLegDiagnostics.count === 0` (`DIRECTION_LEG_UNRESOLVED=0`) |
| `wide-cap-2000-recall` | `wide-cap-2000-recall.json` | `foundInDfs2000OnlyCount`, `foundIn112Count`, `seatedIn28Count`, `submittedCount` |
