# Architecture Decision Records (ADRs)

Canonical decision ledger for the full pure-Rust rewrite of `mev-searcher`.
Numbered sequentially and never renumbered; supersedes require a new ADR.
Authoritative blueprint: `full_rust_architecture_and_fact_gates.md` (baseline commit `729c7db1`, Stage 0 golden manifest `/opt/mev-cloud/golden-stage0/r20261225-729c7db1/STAGE0_MANIFEST.json`).

---

## ADR-001: Zero Transitional Node/N-API Fallback Shell (Skip `app front-door / wire / lift`)

Status: accepted (2026-12-26)

Context:
The repository already contains ~76,602 lines of pure-Rust shared bases (`--no-default-features`, 167 passing tests) inside `listener/rust-enumerator/src/` alongside 9,829 lines of transitional N-API glue (`lib.rs` + `wire_codec.rs`). Stage 0 evidence proved that the transitional N-API bridge itself harbors fatal Node event-loop deadlocks (`lib.rs:L3643` synchronous `#[napi] replay_frames_from_journal` starving 119 async `onCompile` TSFN callbacks during `wall-1x` replay) and accounted for 9 distinct cross-language bridge failure modes across Waves A–C and Dry-Runs v1–v5. Standard `rust-anything app front-door / app wire / app lift` wraps a Rust shell that shells out to Node for unported paths, which would recreate a transitional hybrid runtime.

Decision:
1. Permanently freeze baseline commit `729c7db1` (on `feat/wave-c-rust-anything`) and Stage 0 golden artifacts read-only; add ZERO code or fixes to `listener/rust-enumerator` or any TS↔Rust N-API bridge (including leaving `lib.rs:L3643` unfixed).
2. Build the pure-Rust workspace directly on a fresh branch (`feat/full-rust-rewrite`) as a standalone single binary (`mev-searcher`) with ZERO `napi` / `napi-derive` / `napi-build` dependencies and ZERO Node.js runtime fallback.
3. Explicitly skip `rust-anything app front-door`, `app wire`, and `app lift` (while still using `analyze --whole-app`, `obligations --evidence / --check`, `rules`, `MAP.md`, and per-unit pure-function `bridge -> record -> diff -> fuzz -> gate` per ADR-010).
4. Retain TypeScript/JS ONLY at the offline boundary: BigQuery SQL discovery (`sql-live-input.json` generation), the 25 offline `listener/src/searcher/venues/selector-native/*/discover.mjs` scripts producing the 177 declarative JSON family definitions, and read-only post-run external verification scripts (`latency.py`, `C08`, `run-100b-24g-dryrun.mjs`).

Consequences:
- Eliminates all 9 cross-language N-API/V8 bridge failure classes (140 MB JSON serialization stalls, TSFN shutdown races, `onWaveDisposition` steal races, JS/Rust env split, `lib.rs:L3643` replay deadlock).
- Eliminates Node/V8 heap overhead (targeting `2–4 GiB` RSS vs `9.92 GiB` peak baseline).
- Online TS reference files remain untouched in `listener/` until Wave R5 103-block dry-run passes, at which point online TS and N-API bridge are physically deleted in one clean cutover.

---

## ADR-002: Live-First Synchronized 3-Entrypoint Single Binary (`live | replay | accept`)

Status: accepted (2026-12-26)

Context:
Building offline single-threaded `replay` and `accept` first and bolting on asynchronous `live` concurrency at the end causes narrow trait abstractions that break under real mainnet races (Beacon SSE vs `newHeads`, 6 concurrent orderflow streams, block cut-over barriers, nonce pools, `remoteOrderUnknown`, `cancelGen`, and capital-safety guards). Additionally, `rust-anything analyze --whole-app` misclassified the TS repo shape as `"server"` solely because 4 legacy replay/acceptance helpers bind ephemeral `127.0.0.1` HTTP caching/prefix proxies around Anvil; with in-process MDBX REVM, those loopback servers are obsolete.

Decision:
1. Consolidate all online execution into one pure-Rust CLI binary (`crates/mev-bin` -> `mev-searcher`) exposing three synchronized subcommands: `mev-searcher live`, `mev-searcher replay`, and `mev-searcher accept`.
2. Freeze the core I/O boundary traits in `crates/mev-contracts` from Wave R0-B Day 1 against the **strictest `live` asynchronous concurrency, preemption, revocation, and safety semantics**: `BlockFeed`, `OrderflowFeed`, `WaveSink`, `TelemetryAndJournal`, `RuntimeClock`, and `BlockSnapshot`. `replay` and `accept` implement these exact traits backed by disk/fixture feeds and `DryRunWaveSink`.
3. Every Wave (R1–R4) wires and compiles all three entrypoints synchronously (`live | replay | accept`), while **execution & verification ramp progressively**: 0-CU offline `replay` and `accept` parity gates first -> 103-block `live --dry-run --fresh-prices` under `MemoryMax=24G` -> explicit user-authorized cutover.
4. Production live deployment state (`/opt/MEV/.deploy-live`, `mev-manual-bounded-live.service`, `/opt/mev-cloud/manual-live/current`, `--broadcast`, `--switch-current`) is strictly off-limits throughout the rewrite.

Consequences:
- Zero post-hoc adapter glue between offline replay/accept and live execution.
- Unified telemetry/journal/SQLite output pipeline across all three modes guarantees `replay` and `live` emit identical schemas to `latency.py`, `C08`, `gap-report-v2`, and `wide-cap-2000-recall`.
- Real mainnet shape is a CLI daemon/tool (`live | replay | accept`), not an inbound HTTP server.

---

## ADR-003: Two-Tier Truth Gates (Physical/Contract 1:1 `0 wei` vs Search/Ranking/Concurrency Dominance `>=`)

Status: accepted (2026-12-26)

Context:
Unifying `closure.rs` and `joint_dfs.rs` (absorbing `CsrAdj`, `bloom + TokenAdjOverride`, dual-bound prefix pruning, and final-hop closure indexing) and moving compilation in-process (zero N-API stall) will strictly improve candidate discovery, 28-seat pruning, and preemption timing compared to the legacy TS+N-API baseline. Demanding rigid 1:1 identical intermediate non-profitable candidate lists or preemption timestamps would falsely reject strictly superior pure-Rust execution, whereas relaxing physical pricing or calldata checks would mask real wei-level bugs. Furthermore, local Reth `--minimal` prunes logs after ~1,850 blocks and state after ~10,068 blocks, threatening reproducibility of the `26708684..26708786` golden window.

Decision:
Enforce a strict Two-Tier Truth Gate anchored to Stage 0 frozen truth (`/opt/mev-cloud/golden-stage0/r20261225-729c7db1/`, backed by R0-A+ permanent offline state/log fixtures under `/mnt/reth/golden-stage0-state/r20261225-729c7db1/`):
1. **Tier 1 — Strict 1:1 `0 wei` / Byte-Exact Parity** (zero tolerance):
   - Startup topology (`~178,495` edges, `conflictResources`, `standbyEdgeKeys`, `l1FamilyFingerprint`, `programHash`, `TouchBindings` / `ClaimTouchBindings`).
   - 177/177 L1 selector family calldata bytes & single-leg `amountOut` (`0 wei`), plus `accept` reading all `95,581` quoted edges and matching/exceeding sealed receipt `108/126` (`111/126` ex-Gate 4).
   - 103-block L0 `price-continuation/delta-1..139.bin` and per-frame inline `r2Quotes` (`(amountInRaw, amountOutRaw)` `0 wei`, zero `continuationIdentity` pollution).
   - Static BotVM template bytes, 4-channel EIP-1559 signed RLP & JSON-RPC wire payloads, and same-cycle same-amount REVM `(grossProfitWei, gasUsed)` + `0x16`/`0x17` settlement math on identical candidate sets.
   - Read-only external verifier pass (`latency.py` `unclassified=0, bad_record=0, missing_r2cap=0`; `C08` 0 missed lines, 6/6 identity; `gap-report-v2` `DIRECTION_LEG_UNRESOLVED=0, traceFailedBlocks=[]`; `wide-cap-2000-recall >= 7/7`).
2. **Tier 2 — 100% Winner-Superset Recall & Economic Dominance `>=`** (`0` regressions, strictly better allowed):
   - Unified `enumTable` (zero false drops of winning/healthy pools, zero dirty/withdrawn edge leaks, admitted edges `0 wei` exact; extra mathematical dead-pool pre-pruning allowed).
   - Unified `closure + joint_dfs` enumeration & 28-seat selection (100% recall of all legacy profitable/winning routes and BlockScan positive-spread cycles; every winning route enters 28 seats or is dominated by a higher verified net-profit route).
   - Sequential replay of all `215` live profitable frames from Package B inline `recordingFacts` (gross/net profit `>=` baseline on every single frame, `0` regressions).
   - `wall-1x` real-time preemptive replay & 103-block 24G dry-run: all 4 bid-dominance metrics (`ValidTimelyBids`, `SumBribeWei`, `SumNetProfitWei`, `OnChainWinnerTimelyHits`) strictly `>=` `7C-v5` baseline, with P50/P90/P99 latency strictly `<=` baseline.

Consequences:
- Guarantees zero silent calculation drift on pricing, ABI/BotVM encoding, or transaction signing while unlocking the full algorithmic speed and recall gains of the unified Rust graph/enumeration engine.
- Decouples offline replay permanently from Reth `--minimal` history pruning via R0-A+ state/log fixtures.

---

## ADR-004: 9-Crate Cargo Workspace Split, Fast Dev/Test Profiles & Audited Dependency Lock

Status: accepted (2026-12-26)

Context:
The legacy `listener/rust-enumerator` single crate (`86,431` lines with `lto = "fat"` and `codegen-units = 1`) slows incremental builds dramatically as the full searcher moves to Rust. Whole-app static analysis (`rust/analyze-whole-app.json`) and transitive import tracing of all 3 online entrypoints also surfaced npm dependency fits (`ethers`: `unknown` across 164 online files; `typescript`: `partial` -> `oxc`; `ws`: `good` -> `tokio-tungstenite`) and `node:*` built-in dependencies (`node:crypto` SHA-256 x118 + `randomUUID` x30, `node:zlib` gzip x7 files, `node:sqlite`, POSIX `SIGTERM`) requiring concrete Rust crates and feature flags beyond the initial 6 planned crates.

Decision:
1. Split the pure-Rust rewrite into a 9-crate root Cargo workspace (`exclude = ["listener/rust-enumerator", "rust"]`):
   `mev-contracts`, `mev-revm`, `mev-selector-vm`, `mev-botvm`, `mev-graph-enum`, `mev-core`, `mev-streams`, `mev-submitter`, `mev-bin`.
2. Enable fast incremental compilation for `[profile.dev]` and `[profile.test]` (NO fat LTO); keep `opt-level = 3`, `lto = "fat"`, `codegen-units = 1` strictly in `[profile.release]`.
3. Migrate all 7 existing pure-Rust shared bases (~76k lines, 167 tests) into their target workspace crates, physically stripping `#[cfg(feature = "napi")]` branches and deleting transitional `ws_stream::on_compile_cold_routes`.
4. Lock all required crates in root `Cargo.lock` with zero OpenSSL and zero N-API:
   - **Existing core**: `revm = "40.0.3"`, `revm-inspector = "21.0.3"`, `alloy-primitives = "1.6.0"`, `alloy-rlp = "0.3.15"`, `secp256k1` (`recovery`), `signet-libmdbx`, `tokio`, `tokio-tungstenite` (`rustls-tls-webpki-roots`), `rustls` (`ring`, `std`, `tls12`), `rayon`, `mimalloc`, `serde`, `serde_json`, `num-bigint`, `num-integer`, `hex`, `url`, `futures-util`, `libc`.
   - **6 planned R0-B crates**: `alloy-dyn-abi` (**enable `eip712` feature** for `declarative-runtime-evidence.ts` `verifyTypedData`), `alloy-json-abi`, `reqwest` (`default-features = false`, **features `["rustls-tls", "gzip", "stream"]`**), `rusqlite` (`features = ["bundled"]`), `clap` (`features = ["derive"]`), `arc-swap`.
   - **Audit-discovered required crates/features**: `sha2` (118 SHA-256 calls), `flate2` (7 gzip/gunzip modules), `uuid` (`features = ["v4"]`, 30 `randomUUID` / `replacementUuid` sites), `indexmap` (`features = ["serde"]`, insertion-ordered canonical maps), `chrono` (ISO-8601 UTC formatting/parsing), `regex` (standard regex; `fancy-regex` NOT required because all 6 online lookaround sites are trivial string/byte rewrites), and `tokio` features **`"signal"`, `"rt-multi-thread"`, `"io-util"`** (required for Stage 6.5.4 `SIGTERM` and Beacon SSE).
   - **Explicitly NOT added**: `oxc` (TypeScript AST parsing in `capability-content-hash.ts` and `declarative-module-dependencies.ts` is offline build-time manifest generation only; runtime consumes pre-sealed 177 JSON definitions directly), `fancy-regex`, `openssl`, `napi*`.
   - Full `ethers` decomposition: `alloy-primitives` + `alloy-dyn-abi` (`eip712`) + `alloy-json-abi` + `alloy-rlp` + `secp256k1` (`recovery`, including EIP-7702 `verifyAuthorization`) + `reqwest`.

Consequences:
- Enables parallel 1-Crate-1-Author development with second-scale `cargo test` iteration loops and zero hidden crate blockers in Waves R1–R4.
- Guarantees clean `rustls`/`ring` TLS stack with zero OpenSSL linkage and zero `napi` transitive crates.

---

## ADR-005: Unconditional `mimalloc` Global Allocator in `mev-bin`

Status: accepted (2026-12-26)

Context:
In legacy `listener/rust-enumerator/Cargo.toml:L11` and `lib.rs:L35-L37`, `mimalloc` was gated behind `#[cfg(feature = "napi")]`. Dropping N-API without making `mimalloc` unconditional would silently revert the multi-threaded Tokio + Rayon + REVM process to glibc `ptmalloc2`, causing severe arena fragmentation and RSS bloat under 24G cgroup limits.

Decision:
Install `#[global_allocator] static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;` **unconditionally** in `crates/mev-bin/src/main.rs`, with `mimalloc` as a non-optional dependency (no feature gate). Verify presence via `cargo tree -p mimalloc` in R0-B verification.

Consequences:
- Deterministic low-fragmentation allocation across Tokio, `HOT_POOL`, `BULK_POOL`, and `JournalActor`.
- Supports the Wave R5 RSS target of `2–4 GiB` under `MemoryMax=24G` with `memory.events.max == 0` and `oom == 0`.

---

## ADR-006: Lock-Free Zero-Copy `ArcSwap<BlockSnapshot>` (`Arc<StaticTopology>` + Incremental `Arc<QuoteOverlay>`)

Status: accepted (2026-12-26)

Context:
Dry-Run `7C-v2` hit a live two-thread `RwLock` ABBA deadlock (`R-18`), and naive per-block deep-copying of ~178,495 topology edges into a new snapshot would stall block cut-overs for hundreds of milliseconds (`R-28`), while unsynchronized cut-over writes can leak stale-block quotes into a new head (`R-10`).

Decision:
1. Replace the 7-level cross-module `RwLock` hierarchy with an immutable `BlockSnapshot` published atomically via `ArcSwap<BlockSnapshot>`.
2. Strictly split `BlockSnapshot` into:
   - `Arc<StaticTopology>`: immutable ~178k-edge graph topology, resources, conflict resources, and standby index, reused **zero-copy** across blocks (`Arc::clone` only).
   - `Arc<QuoteOverlay>`: per-block incremental L0 + R2 + self-heal quote overlay built on background workers (`BULK_POOL`) and published via atomic `ArcSwap::store` (`< 20 ms` cut-over).
3. Tag every snapshot and transition with monotonic `execution_epoch` and `self_heal_epoch` (`R-10`), and preserve global lock ordering (`r2_probes < standby < single_leg < topology < edge_slot_map < slot_to_edge_id < joint_session`) wherever internal state locks remain (`R-18`).

Consequences:
- Eliminates cross-module reader/writer deadlocks by construction.
- Guarantees lock-free hot-path reads and `< 20 ms` block cut-over latency without 178k-edge clones.

---

## ADR-007: Tokio Isolation, Single-Flight Cold-Compile, `HOT_POOL` Tiered Admission & Fixed-Thread-Slot MDBX Bounds

Status: accepted (2026-12-26)

Context:
Removing Node/N-API does NOT automatically prevent latency collapse if CPU-heavy compilation or MDBX I/O runs on Tokio threads (`R-26`), if block-boundary frame bursts stampede `HOT_POOL` with duplicate cold dynamic ABI compilations (`R-27`), if Rayon `par_iter()` pools run infinite `loop {}` workers causing LIFO stack pinning (`R-20`), if noisy Public Mempool traffic starves State-Stream/MEV-Share/SERVO on `HOT_POOL`, or if unbounded threads open MDBX RO transactions exhausting reader slots (`MDBX_READERS_FULL`, `R-29`).

Decision:
1. **Tokio I/O Strict Isolation (`R-26`)**: Tokio async tasks perform ONLY network I/O, WS/SSE framing, keepalive/Ping→Pong (`< 5 ms`, `R-16`), and lightweight routing. Synchronous BotVM/ABI compilation, snapshot construction, and MDBX access are strictly forbidden on Tokio threads and must dispatch to `HOT_POOL` / `BULK_POOL`.
2. **Single-Frame Rayon Dispatch (`R-20`)**: Dispatch one bounded task per frame via single-frame `spawn`; never put infinite `loop {}` workers inside Rayon pools. Thread `cancel_flag` directly into `LocalClosureCollector::check_deadline()` (`< 0.5 ms` abort, `R-21`).
3. **Single-Flight Cold-Compile & Chunked Prewarm (`R-27`)**: Retain `CycleTemplateCache` single-flight deduplication and chunked `BULK_POOL` prewarm across block boundaries.
4. **Tiered `HOT_POOL` Admission (`R-29`)**: Enforce `HotPoolTier` on `shared_hot_pool`: `HighPriority` (State-Stream, MEV-Share, SERVO) has priority admission; `BestEffortMempool` (Public Mempool R1) uses a bounded `try_acquire` permit semaphore that drops stale pending txs at high watermark rather than queuing high-priority frames. `BULK_POOL` yields whenever `HOT_IN_FLIGHT > 0` (`R-03`).
5. **Fixed-Thread-Slot MDBX Discipline (`R-29`)**: Only fixed long-lived worker threads in `HOT_POOL` and `BULK_POOL` may open MDBX RO short transactions (released between chunks). Tokio, `JournalActor`, and `rusqlite` threads are physically barred from touching `MdbxEnv` (enforced via thread-slot guard and unit tests).

Consequences:
- Protects WS Ping→Pong and SERVO 5s heartbeats under heavy load.
- Prevents `MDBX_READERS_FULL` and noisy-neighbor starvation across all 6 concurrent orderflow streams.

---

## ADR-008: Mandatory Injected `RuntimeClock` & Complete Single-Owner `WaveSink` / `WaveDisposition`

Status: accepted (2026-12-26)

Context:
Raw `SystemTime::now()` calls inside core logic break deterministic historical replay (`sequential` and `wall-1x`) by falsely expiring historical frame deadlines and TTLs. Meanwhile, Wave B/C exposed race bugs when multiple callbacks competed to stamp `firstWaveReadyAtMs` or emit `frame_lifecycle` records, or when dry-run skipped EIP-1559 signing and skewed `wall-1x` latency measurements.

Decision:
1. **Mandatory `RuntimeClock` (`mev-contracts`)**: Elevate `RuntimeClock` (`SystemClock`, `VirtualClock`, `RebasedWall1xClock`) to a required injected dependency across `SearcherCore`. Enforce a Stage 7A CI static check forbidding raw `SystemTime::now()` inside `crates/mev-{core,graph-enum,selector-vm,botvm}/src` (outside explicit clock/telemetry/test modules).
2. **Complete Single-Owner `WaveSink` (`mev-contracts`)**: From Day 1, `WaveSink` owns the full terminal wave lifecycle:
   - Pre-sign `validate_quote_dependencies()` checking only edges actually used by the winning wave (`R-08`), with `0`-sentinel for absent shared-state addresses (`R-07`) and monotonic `venueQuoteVersion` / `sharedStateVersions` (`R-09`).
   - Real `fast_sign` EIP-1559 signing executed in BOTH `LiveWaveSink` and `DryRunWaveSink`, stamping `first_wave_ready_at_ms` immediately post-sign so `wall-1x` dry-run latency is 100% honest.
   - Single-ownership `WaveDisposition` returned as the sole authority to write `frame_lifecycle` (eliminating multi-callback lifecycle steals).
   - First-class `revoke_or_replace(RevokeOrReplaceRequest)` supporting `replacementUuid`, `cancelGen`, and `remoteOrderUnknown` active-order preservation (`R-15`).

Consequences:
- Guarantees bit-faithful deterministic replay under `VirtualClock` and honest physical timing under `RebasedWall1xClock`.
- Structurally prevents duplicate or stolen `frame_lifecycle` emissions and ensures `215/215` merged profitable lifecycle parity.

---

## ADR-009: Stage 6.5.4 Run-Directory Artifact Boundary, Ordered `SIGTERM` Drain & External Harness Contract

Status: accepted (2026-12-26)

Context:
External dry-run and verification tooling (`run-100b-24g-dryrun.mjs`, `latency.py`, `C08`, `wide-cap-2000-recall`) parses exact log prefixes, JSONL schemas, SQLite tables, and close receipts. Mixing harness-owned files into the searcher or exiting abruptly on `SIGTERM` causes missing lifecycle records, dirty close markers (`recorder_close.clean=false`), and truncated SQLite indexes.

Decision:
1. **Strict Artifact Ownership (`RunDirContract` in `mev-contracts`)**:
   - **Owned by `mev-searcher` (8 artifact families)**: `live.log`, `state-stream-frames*.jsonl` (32 MiB rotation, `0600`), `orderflow-journal/` + `orderflow-journal-close-receipt.json`, `flight-recorder/index.sqlite` (via bundled `rusqlite`), `effective-mid-progress.json`, `routes.jsonl` (with `.lock`), `price-continuation/`, and `*-shadow.jsonl`.
   - **Owned exclusively by external harness `run-100b-24g-dryrun.mjs` (NEVER written by `mev-searcher`)**: `config.json`, `request.json`, `window.json`, `dryrun-progress.json`, `dryrun-summary.json`, `health.json`, `ended.json`.
2. **Fixed 5-Step `SIGTERM` Graceful Shutdown Order**:
   1) Stop ingesting new orderflow/block frames;
   2) Drain all in-flight frames through `WaveSink` to emit their sole `frame_lifecycle` record;
   3) Flush `JournalActor` -> emit `recorder_close` (clean truth table, `R-17`) and `orderflow-journal-close-receipt.json`;
   4) Flush & cleanly close `rusqlite` `flight-recorder/index.sqlite`;
   5) Exit cleanly with code `0`.
3. **Zero-Edit External Verifier Compatibility**: Keep `latency.py`, `C08`, and `wide-cap-2000-recall` unmodified; switch release `profile` launch target and `releaseSha256` verification subject from `node` / `.node` to the `mev-searcher` binary at Wave R5.

Consequences:
- Ensures `recordedFrames === recordedLifecycleEvents`, `recorder_close.clean === true`, `0` missing C08/latency fields, and drop-in compatibility with existing operational harnesses.

---

## ADR-010: Dual-Layer `/rust-anything` Discipline (Global Audit + Local Pure-Unit Gate, Zero Hot-Path Glue)

Status: accepted (2026-12-26)

Context:
Feeding stateful, I/O-heavy, or unexported TS modules to `rust-anything bridge` produces `blocked`/`kept` stubs or tempts agents to hand-copy TS logic into adapters, while shipping N-API `serde_json::Value` wrapper glue on hot paths destroys microsecond latency (`E-04`). Conversely, skipping `/rust-anything` entirely loses machine-checked characterization recordings, fuzzing, obligation tracking, and rules continuity.

Decision:
Apply `/rust-anything` in two strictly separated layers:
1. **Global Layer (Wave R0-B once, continuously updated)**:
   - Run `rust-anything analyze --whole-app` (`rust/analyze-whole-app.json`, `rust/analyze-plan.md`) and `rust-anything obligations . --evidence --json` (`rust/obligations-source.toml`, `rust/obligations-evidence.json`).
   - Maintain the 4 canonical truth files under `rust/`: `DECISIONS.md`, `GLOSSARY.md`, `RULES.md` (via `rust-anything rules --add`), and `MAP.md` (cross-checked against `rust-anything map --write`).
   - **Strict governance**: Agents NEVER run `obligations waive`, `obligations attest`, or write `rust/obligations-bindings.toml` autonomously; every waiver/attestation/binding requires explicit item-by-item user approval. Never use `--accept-*` gate loosenings without explicit user approval.
   - Defer `rust/app-cases/` until short, deterministic 0-CU `mev-searcher` CLI validation cases (`--help`, bad args, fail-closed missing env) can run cleanly without live RPC or long replays.
2. **Local Pure-Unit Layer (Waves R1–R4)**:
   - Strictly target **I/O-free pure deterministic TS exports** (e.g., RequestProgram IR, dynamic ABI/error codecs, call-tree folding, identity hashing, effective-mid math, price-continuation codecs, BotVM static/dynamic lowering & rounding, settlement/packer/bribe/RLP formulas).
   - Enforce the 5-step gate: thin zero-logic `adapter.ts` forwarding `729c7db1` exports -> `bridge --end-state scaffold` -> `record --pin-clock --inputs <Stage 0 real samples>` -> split inner zero-JSON strongly-typed `core.rs` + outer thin `port.rs` -> `build -> diff N/N -> fuzz --keep -> gate`.
   - **Merge ONLY zero-JSON `core.rs`** into workspace crates (never ship `napi` or `serde_json::Value` glue in hot paths). Any post-parity optimization lands in a separate commit verified under ADR-003.
   - Stateful/MDBX/REVM/Tokio/concurrent modules bypass `bridge` and prove correctness through pure-Rust integration tests + Stage 0–7 fact gates.

Consequences:
- Combines mathematical input/output characterization of all pure algorithms with zero-overhead idiomatic Rust hot paths and complete obligation traceability.

---

## ADR-011: Multi-`/swarm` `git worktree` 1-Crate-1-Author Isolation & Mandatory Stage 7A 10-Second CI

Status: accepted (2026-12-26)

Context:
Prior execution uncovered 7 orchestration failure modes (`E-01`..`E-07`): overloaded single workers, overlapping edits on shared workspaces fighting over `target/` locks, mutable shared contracts breaking parallel authors mid-wave, and late detection of systemic deadlocks/log-schema mismatches only after 45-minute dry-runs.

Decision:
1. **Strict Ownership (`E-01`, `E-02`, `E-03`)**: Freeze `crates/mev-contracts` (with zero silent defaults on critical switches) before spawning parallel authors. Assign **1 Crate (or 1 disjoint subdirectory) = 1 Author** with explicit zero-overlap file tables in `rust/MAP.md`. Code authors run exclusively in isolated `workspace:"share"` / git worktrees and commit locally; `@verifier` and `@monitor` run read-only in `workspace:"inherit"`; `@integrator-2` merges serially onto `feat/full-rust-rewrite`.
2. **Mandatory Stage 7A 10-Second Real-Tool CI (`E-05`)**: Maintain `scripts/stage7a-ci.sh` as a mandatory exit gate on every Wave R0-B..R5:
   - Full `cargo test --workspace` (167+ migrated pure-Rust tests + new Wave tests, zero weakened/ignored tests);
   - `cargo clippy --workspace --all-targets -- -D warnings` (0 warnings);
   - Static checks: zero `napi*` crates in `crates/*`, zero raw `SystemTime::now()` inside core business crates;
   - Offline 5-frame real-tool contract harness feeding generated logs/JSONL directly into real `latency.py` (`unclassified=0, bad_record=0, missing_r2cap=0`) and real `C08` (`verifyIdentity PASS`, `0` missed lines);
   - Concurrency stress tests: ABBA deadlock regression, dual-stream no-Rayon-stack-pinning tail latency test, and `stale_tip` classification test (`r2_infra_error == 0`).
3. **Environment Hygiene (`E-07`)**: Every worker/script exports `PATH="$HOME/.cargo/bin:$PATH"`, runs strictly as non-root `eunice` (never `sudo`/`uid=0`), and prunes temporary intermediates at Wave exit keeping `/` free `>= 15 GiB`.

Consequences:
- Catches schema, deadlock, stack-pinning, and clock regressions in 10 seconds per Wave rather than 45 minutes into a dry-run.
- Eliminates git/cargo lock collisions across parallel swarm authors.

---

## ADR-012: Astra 6.3 / Codex 2-Round Counter-Review Circuit Breaker

Status: accepted (2026-12-26)

Context:
Early external reviews in Waves A–B drifted into 5–7 rounds of reactive point-patching and risked `codex exec` stdin hangs or active-turn thread collisions (`E-06`). Wave C proved that a strict 2-round read-only counter-review with Coordinator source triage and user sign-off achieves rapid, high-signal P0 closure without churn.

Decision:
1. Run independent Astra 6.3 / Codex P0 counter-reviews at two major milestones: **Wave R3** (core compute/enumeration/BotVM closure) and **Wave R4** (full 3-entrypoint/6-stream/submitter/safety closure).
2. **Read-Only Execution Safety**: Always invoke with `< /dev/null`, 30-second `thread.started` watchdog, and pre/post `git status` + `git diff` + new-file SHA-256 verification (`READONLY_GUARD_PASS`). Open a fresh clean audit thread if an existing thread collides or accumulates stale context.
3. **Locked Review Scope**: Review exclusively for real loss-of-funds, `0 wei` math/encoding defects, capital-safety guard bypasses, concurrency deadlocks/races, crashes/OOM, and silent defaults; reject out-of-scope style nitpicks.
4. **Coordinator Independent Triage & User Gate**: Before fixing anything, Coordinator verifies every finding directly against source and classifies it into Tier 1 (confirmed P0 must-fix), Tier 2 (low-risk opportunistic hardening), or Tier 3 (false positive / out-of-scope rejection), presenting the triage to the user for explicit approval.
5. **Hard 2-Round Circuit Breaker**: Apply approved fixes once via parallel `/swarm` authors, then run Round 2 targeted read-only verification. If Round 2 still surfaces unresolved P0 defects, **trip the circuit breaker immediately** — halt patching and escalate to user + Coordinator + Astra for a first-principles architectural review.

Consequences:
- Guarantees adversarial P0 safety coverage at the two highest-risk architectural boundaries while preventing multi-round patch spirals.
