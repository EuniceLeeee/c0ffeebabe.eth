# Full-Rust Migration Map (`rust/MAP.md`)

> **Goal**: Single standalone pure-Rust binary `mev-searcher` (`live | replay | accept`) replacing all online TypeScript and N-API bridge code with **zero Node.js fallback**, **zero `napi` crates**, and **100% Stage 0–7 fact-gate parity**.
>
> **Pointers (never duplicate)**:
> - Architecture decisions: [`rust/DECISIONS.md`](./DECISIONS.md) (`ADR-001`..`ADR-012`)
> - Canonical naming dictionary: [`rust/GLOSSARY.md`](./GLOSSARY.md)
> - Port & execution rules: [`rust/RULES.md`](./RULES.md) (`R-01`..`R-29`, `E-01`..`E-07`)
> - Machine-generated analyze plan: [`rust/analyze-plan.md`](./analyze-plan.md) & [`rust/analyze-whole-app.json`](./analyze-whole-app.json)
> - Obligation scope & evidence: [`rust/obligations-source.toml`](./obligations-source.toml) & [`rust/obligations-evidence.json`](./obligations-evidence.json)
> - Stage 0 golden baseline: `/opt/mev-cloud/golden-stage0/r20261225-729c7db1/STAGE0_MANIFEST.json` (`729c7db1`)
>
> **Audit Totals**: **754** source files accounted for (**723** in initial online scope + **29** newly discovered runtime-imported files outside initial glob + **2** `accept` entrypoint files under `listener/src/searcher/test/`) -> **0 orphans**, **0 unmapped files**.

---

## 1. ADR Index

| ADR | Summary | Status |
|---|---|---|
| ADR-001 | Zero transitional Node/N-API fallback shell (skip `app front-door / wire / lift`; freeze `729c7db1`) | accepted |
| ADR-002 | Live-First synchronized 3-entrypoint single binary (`mev-searcher live \| replay \| accept`) | accepted |
| ADR-003 | Two-Tier Truth Gates (1:1 `0 wei` physical/contract layers vs 100% winner-superset & dominance `>=`) | accepted |
| ADR-004 | 9-Crate Cargo workspace split, fast dev/test profiles & audited dependency lock | accepted |
| ADR-005 | Unconditional `mimalloc::MiMalloc` global allocator in `crates/mev-bin/src/main.rs` | accepted |
| ADR-006 | Lock-free zero-copy `ArcSwap<BlockSnapshot>` (`Arc<StaticTopology>` + incremental `Arc<QuoteOverlay>`) | accepted |
| ADR-007 | Tokio isolation, Single-Flight cold-compile, `HOT_POOL` tiered admission & fixed-thread-slot MDBX bounds | accepted |
| ADR-008 | Mandatory injected `RuntimeClock` & complete single-owner `WaveSink` / `WaveDisposition` | accepted |
| ADR-009 | Stage 6.5.4 run-directory artifact boundary (8 searcher vs 7 harness), ordered 5-step `SIGTERM` drain | accepted |
| ADR-010 | Dual-layer `/rust-anything` discipline (global audit + local pure-unit `gate`, merge `core.rs` only) | accepted |
| ADR-011 | Multi-`/swarm` `git worktree` 1-Crate-1-Author isolation & mandatory Stage 7A 10-second CI | accepted |
| ADR-012 | Astra 6.3 / Codex 2-round counter-review circuit breaker (Wave R3 & Wave R4) | accepted |

---

## 2. Wave Execution Plan, Claims & Status Ledger

| Wave | Scope & Target Crates / Paths | Owner / Claim | State | Exit Gate |
|---|---|---|---|---|
| **Wave R0-A** | Freeze 0-CU Stage 0 golden baseline (`Package A-1/A-2/A-3`, `Package B` 103-block dry-run, `729c7db1` read-only) | `coordinator` / `integrator` | `done` (2026-12-25) | `STAGE0_MANIFEST.json` sealed, `/` `>= 25G` |
| **Wave R0-A+** | Rescue `<23h` Reth MDBX state (`26708683..26708787`) & recent 100-block unpruned logs to `/mnt/reth/golden-stage0-state/r20261225-729c7db1/` | `r0-fixture-rescue` | `done` (2026-12-26, `#456`/`#461` PASS) | Bit-exact spot-checks vs `127.0.0.1:8545` + manifest updated |
| **Wave R0-B (Audit)** | Global `rust-anything analyze --whole-app`, `obligations-source.toml` + `--evidence`, `rust/{MAP,DECISIONS,GLOSSARY,RULES}.md` (only `rust/**`) | `r0-ra-audit` | `done` (2026-12-26, `c4c17b11` PASS) | Commit on `wt/r0-ra-audit`, 0 orphans, 0 unauthorized waivers/attestations/bindings |
| **Wave R0-B (Workspace)** | 9-crate root `Cargo.toml` + `Cargo.lock`, unconditional `mimalloc`, Live-First `crates/mev-contracts`, migrate 7 pure-Rust bases (167+ tests, 0 `napi`), `crates/mev-bin` 3-entrypoint CLI, `scripts/stage7a-ci.sh` | `integrator-2` | `done` (2026-12-26, `406b7de5`/`#461` PASS) | `cargo test --workspace`, `clippy -D warnings`, `stage7a-ci.sh` PASS, `@verifier` PASS |
| **Wave R1** | Stage 1: `crates/mev-selector-vm/` (`w1-selector-vm` `ebd04e93`), `crates/mev-core/src/{ready,touch}/` (`w1-touch-ready` `349bebf5`), `crates/mev-bin/` + `crates/mev-core/src/telemetry/` (`w1-bin-telemetry` `d38f7a85`) + `integrator-2` 3-entrypoint wiring | `w1-selector-vm` / `w1-touch-ready` / `w1-bin-telemetry` / `integrator-2` | `done` (2026-12-26, `aa7c1b3d`/`#476` PASS) | 177/177 family calldata & `amountOut` `0 wei`, 5/5 `/rust-anything gate`, `l1FamilyFingerprint` SHA-256 1:1, 178k Ready & 100-block `TouchBindings` 1:1, 3-entrypoint compile + Stage 7A |
| **Wave R2** | Stage 2A+2B: `crates/mev-core/src/pricing/` (`w2-l0-pricing` `d5b4d4c5`), `crates/mev-core/src/r2_overlay/` (`w2-r2-overlay` `8c654a49`), `crates/mev-streams/src/block_feed/` (`w2-block-feeds` `e460c160`) + `integrator-2` `SearcherCore`/`mev-bin` end-to-end wiring | `w2-l0-pricing` / `w2-r2-overlay` / `w2-block-feeds` / `integrator-2` | `done` (2026-12-26, `c6b7dce1`/`#491` PASS) | 103-block `delta-1..139.bin` & R2 `0 wei`, 3/3 `/rust-anything gate`, R-25 `H->H+1` force-refresh test, mock Beacon/`newHeads` + reorg + `ArcSwap` `< 20ms` + Stage 7A |
| **Wave R3** | Stage 3+4: `crates/mev-graph-enum/` (`w3-graph-enum` `469dcbfb`), `crates/mev-botvm/` (`w3-botvm` `93c9c7cd`/`396a22d2`), `crates/mev-core/src/accept/` (`w3-accept-core` `787941f8`/`a5d1e65c`) + `integrator-2` `mev-bin accept` CLI wiring + **Astra #1 Convergence** (`5a1a93c5` -> `3c8d901d`: all 19 P0 + 6 P1 + `D1–D9` converged; sole `unified/seeds.rs`, `mev-revm::sqlite_fixture`, `ShardedQuoteMap(4096)`, `r2_overlay::self_healer::SingleLegSelfHealer`, deleted `~5.1kL` duplicate DFS, Option A R-24 capacity ranking intact, `224 -> 112 -> 28`, default `6` hops) | `w3-graph-enum` / `w3-botvm` / `w3-accept-core` / `r3f-*` / `integrator-2` | `done` (2026-12-26, `3c8d901d`, `@verifier` + Astra #1 Round 1+2 PASS) | Zero false drops / zero dirty leaks, 100% winner recall superset (`215/215` + synthetic `26/26` + `199 >= 43`), BotVM static bytes 1:1 (`78/78` + 5/5 `/rust-anything gate`), `accept` `112/126` (`>= 108/126`) reading `95,700` edges, `stage2a_4 < 20ms` in default test mode, Stage 7A + Astra #1 (<=2 rounds) |
| **Wave R4 (`C1`)** | Stage 5+6+6.5: `crates/mev-core/src/{sizing,settlement}/` (`w4-sizing-settle` `5a420586`), `crates/mev-submitter/` (`w4-submitter-safety` `a993790c`), `crates/mev-streams/src/orderflow/` + `r2_overlay` + `searcher_core` (`w4-orderflow-core` `999c8c46`), `crates/mev-core/src/telemetry/` + `crates/mev-bin/` (`w4-telemetry-bin` `b8b4e8fa`) + `integrator-2` integration: physically deleted `crates/mev-core/src/hot_pipeline.rs` (`D2`/`P1-04`, 0 refs), canonical `UnifiedOpportunityEvaluator` live-wired across all 7 modes into `SearcherCore` & `mev-bin` (0 `NoopOpportunityEvaluator` in prod), closed all 4 R3 residuals (`P0-05`, `P0-18`, `N03`, `P0-10`), `run-artifacts-manifest.json` fail-closed | `w4-sizing-settle` / `w4-submitter-safety` / `w4-orderflow-core` / `w4-telemetry-bin` / `integrator-2` | `done` (2026-12-26, `C1` = `bee6ae33` on `feat/full-rust-rewrite`) | 5/5 `/rust-anything gate` (`17,030/17,030` rec, `61,198/61,198` fuzz), Gate A `215/215` enum + `162/162` REVM (`154/162` waves, gross `+34.1%`, net `+19.0%`, bid `+37.4%` vs TS 7C-v5), Gate B `wall-1x` `latency.py candidate100ms=PASS` + `C08_PASS` + Node 26 `node:sqlite` + `manifest` + `gap-report-v2` + 4-metric bid dominance, 4-channel RLP 1:1, Stage 6.5 guards fail-closed, Stage 7A PASS |
| **Stage 2 (`C2`)** | Early Physical Deletion of Online TS & N-API Bridge (`w4c-purge-ts`: delete `listener/rust-enumerator/`, `listener/revm-sim/`, online TS under `listener/src/`, keep strict offline boundary `venues/selector-native/**` + `colab-warm-pool.ts` / `colab-a100-runner.ts` / `parquet-trace-engine.ts` + `blockscan-bigquery-activity.ts`; decouple `stage7a-ci.sh` + tests onto Node 26 `node:sqlite` & immutable Stage 0 golden baseline + gate `1f`), Audit Items **A1–A4** (`w4c-revm-unify`: delete `inproc_revm.rs` + unify receipt decoding + `simulate_victim_tx_inproc`; `w4c-dedup-clean`: A2 `coinbase_bribe.rs` -> `mev-botvm`, A3 lock out `joint_dfs.rs` DFS entrypoints, A4 delete hand-rolled `keccak_f1600`), Production Wiring **B1–B4** (`w4c-eval-r1-heal` + `w4c-bin-wiring`: real `L0EngineBlockPricer` `0.02 WETH`, shared `RevmCoreInner` + `register_probes`, 4-mode victim R1->R2 + `SingleLegSelfHealer` on `BULK_POOL` + `ReadyClaimOpportunityProvider`, real `gap-report-v2.json` & `wide-cap-2000-recall.json` metrics) | `w4c-purge-ts` / `w4c-revm-unify` / `w4c-dedup-clean` / `w4c-eval-r1-heal` / `w4c-bin-wiring` / `integrator-2` | `done` (2026-12-26, `C2` = `8adfddb9`, `@verifier` PASS `#617`) | `stage7a-ci.sh` 5/5 PASS (incl. `1f` 0-online-TS / 0-N-API, `254` tests in `1m27s`), 0 `inproc_revm.rs`, 0 duplicate BotVM/keccak/DFS, B1–B4 unit+integration PASS, Gate A+B PASS |
| **Astra #2 (`C3`)** | Wave R4+Stage 2 Astra 6.3 counter-review closure (ADR-012): **ALL 15 P0s (`P0-01`..`P0-15`), ALL 8 P1s (`P1-01`..`P1-08`), & ALL 5 Gate Upgrades (`G-01`..`G-05`)** merged cleanly across 5 parallel worktrees (`a2-mdbx-r1`, `a2-submitter-streams`, `a2-core-searcher`, `a2-evaluator`, `a2-bin-gates`) + **7 zero-dual-track cross-branch unifications** (`L0PricingEngine::run_cold_start_multi_hop_pricing` + `restore_snapshot_for_parent` sole pricing path; `OrderflowPayload::SimulatedCall` separate from `RawTx`; `GuardedOverlayQuoteVersionSyncSink` directly on live `StateStreamFeedConfig`; `evaluate_claim_opportunity_verified` three-way Claim proof; `LiveMultiChannelWaveSink::new_multi_channel` + `LiveSafetyRuntimeState::for_live_broadcast` + `SubmissionContext` sole submitter path; `run_r3a_sizing_inproc_with_cancel` `<1ms` EVM cancel + `HotPoolTier` enforcement; `orderflow-journal/payloads.jsonl` lossless provenance; `verify_final_sweep_on_revm: true` exact signed `gas_limit` + wallet-checked headroom escalation; `stage7a-ci.sh` Gate `1g` + `g05_production_assembly_*` + strengthened Gate A/B exact target recall & strict net dominance) | `a2-mdbx-r1` / `a2-submitter-streams` / `a2-core-searcher` / `a2-evaluator` / `a2-bin-gates` / `integrator-2` | `done` (2026-12-26, `C3` = `8f9fba6d` on `feat/full-rust-rewrite`, `@verifier` PASS `#643`) | Zero open P0/P1 findings, `clippy -D warnings` 0 warnings, `stage7a-ci.sh` 5/5 PASS (incl. `1f` + `1g` + `g05_production_assembly_*`), strengthened release Gate A (`215/215` exact target recall + strict gross/net/bid dominance) & Gate B (`4/4` Wall1x `latency.py candidate100ms=PASS` + `C08_PASS` + strict net dominance) PASS |
| **Wave R5 (`C4`)** | Stage 7C Final Seal (Pure-Rust v1.0): live mainnet `mev-searcher live --dry-run --fresh-prices` over local Reth 2.12.1 MDBX (`/mnt/reth/mainnet/db`, 0 Alchemy CU) + Nimbus Beacon SSE (`127.0.0.1:5052`) + Reth WS (`127.0.0.1:8546`) under `systemd-run --user --scope -p MemoryMax=24G` (`/mnt/reth/cargo-targets/wave-r5-dryrun/soak-103b`). Live Reth 2.12.1 hardening landed & regression-tested: Reth V2 static-file `HeaderNumbers` tip verification + 256-block `BLOCKHASH(n)` sliding window, `ReadOnlyMmap` seqlock retry + `PoolStateCache` balance-slot caching + per-token vs fatal infra error separation, live multi-block union catch-up (`apply_live_union_catchup_block`) + same-head idempotency, canonical L0 log matcher (`match_block_logs_canonical_l0`, filtering scoped singleton managers & ERC-20 token emitter asset fanout), live `SIGTERM` yield + `block_in_place` offloading, and bounded `UnifiedEnumTable` (`max_cached_enum_tables=1` live / `2` default) + `seat_template_cache` pruning | `integrator-2` | `done` (2026-12-27, Pure-Rust v1.0 `C4` = `6f38686a`, `@verifier` PASS `#675`) | **104 unique contiguous live mainnet blocks** (`26,717,829..=26,717,932`, `0` gaps, `105` cutovers incl. 1 real live mainnet same-height reorg at `26,717,908` cleanly rolled back), `publication-observer` `p50=498ms / p95=955ms / max=1,853ms`, `41,300` initial quotes (`654` R2 probes), **`24,316` evaluated live tasks** (`12,181` `public-mempool` + `11,935` `mev-share` lossless `payloads.jsonl`), `24,119/24,119` orderflow journal records (`clean=true`, `flushErrors=0`), cgroup **`memory.peak=7.70 GiB / 24.00 GiB`** (final `4.81 GiB`, `anon=3.91 GiB` flat from blk 27..105, `oom=0`/`max=0`), clean `SIGTERM` 5-step exit `0` (`hadGap=false`, `manifestWritten=true`, Node 26 `node:sqlite` readable), `clippy -D warnings` 0 warnings, `stage7a-ci.sh` 5/5 PASS (`333` tests), Release Gate A (`215/215` recall, `154/162` waves, gross `+35.1%`/net `+18.8%`/bid `+35.7%`) & Gate B (`4/4` Wall1x `p50=63ms`/`max=84ms`, `candidate100ms=PASS`, `C08_PASS`, gross `+50.5%`/net `+66.5%`/bid `+69.3%`) PASS, binary SHA-256 `2a2b7b8012f969174238e54ae42042be6abfbd6cb0fa7fddb914c8859d50791c`, `729c7db1` untouched |
| **Post-Seal U1 (`C5`)** | Native L0 `token_ref_amounts` (`0.02 WETH` frozen default `DEFAULT_EFFECTIVE_WETH_INPUT_WEI`, maximum legal `<=4`-hop non-repeating valid output rule, stratified same-pool policy, Pass-1/Pass-2 non-downgrade, non-cascading updates & reorg rollback; `u1-l0-ref-amount` `8456b9f1`) + Complete Removal of Capacity & Depth Ranking (`D1-F` replacing `R-24` across all 3 sites `econ_rules.rs` / `unified/selector.rs` / `closure.rs` + `evaluator.rs`, adopting pure-spread **`12/5`** short-hop floor [`12+5+11=28`] capturing `26708661/titan-eu/seq=970,986`; `u1-remove-cap-rank` `8182f894`) | `u1-l0-ref-amount` / `u1-remove-cap-rank` / `integrator-2` | `done` (2026-12-27, `C5` = `8a517e6d`, `@verifier` PASS `#686`) | `clippy -D warnings` 0 warnings, `stage7a-ci.sh` 5/5 PASS (`333` fast-CI tests), `stage2a_l0_pricing` **15/15 PASS** (U1-G1..G5 + Stage 2A.1..2A.5, cutover `max=13.812ms < 20ms`), release `stage3_4_unified_enum` **7/7 PASS** (U1-G5 `D1-F` 225/225 bit-exact + U1-G6 `seq=970,986` `12/5` direct-seated + Stage 4.3 `direct_in_28=215/215`, `no_inc=215/215`, `0` displaced), Release Gate A (`215/215` recall, **`158/162`** waves [`+4` vs `C4`], gross `57,168,894,314,887,833` [`+60.19%` vs `C4` / `+116.48%` vs TS], net `498,187,125,132,125` [`+57.59%` vs `C4` / `+87.17%` vs TS], bid `40,191,010,036,298,528` [`+97.97%` vs `C4` / `+168.56%` vs TS]) & Gate B (`4/4` Wall1x `p50=67.0ms`/`p90=80.0ms`/`max=80.0ms`, `candidate100ms=PASS`, `C08_PASS`, gross `2,810,993,833,407,802` [`+11.41%` vs `C4` / `+67.72%` vs TS], net `26,459,452,233,504` [`+12.07%` vs `C4` / `+86.61%` vs TS], bid `2,556,667,517,406,229` [`+12.40%` vs `C4` / `+90.27%` vs TS]) PASS, release binary `26M` SHA-256 `cab42ee0744ef41d807834a58aae4988f49e9d6112c22c1fa62e125f892bfef5` |
| **Post-Seal U2 (`C6..C6.3`)** | `0x16` Multi-Cycle Packing Upgrade (`[U2-0x16]`: `u2-0x16-packer` `37116567`) + Default Dual Bombora/Titan-EU State-Stream & `MEV_BLOCKER_KEY` (`live-stream-env-fix` `2bffe8a5`, `C6 = a982f03b`, `@verifier` PASS `#697`); Live hotfixes `C6.1` (`fd967f1c`: live defaults `max_probe_edges=400`, `min_net=1e12`, `bid_step`, real `venues`/`slots`), `C6.2` (`92e9ba6d`: `default_recorder` bundle across all 4 R2 call sites + `SingleFlightBulkColdProbeCompiler` on `BULK_POOL`), and critical P0 **`C6.3`** (`3809bfee`, `@verifier` PASS `#712`: exact `MDBX_GET_BOTH_RANGE` lower-bound semantics in `ReadOnlyMmap::dupsort_get_prefix` eliminating stale-separator zero reads on multi-level `HashedStorages` + `StateStreamShadowRecord::amount_in_weth` = `optimal_amount_in_raw`; `149/149` 100% live Reth parity) | `u2-0x16-packer` / `live-stream-env-fix` / `integrator-2` | `done` (2026-12-27, `C6 = a982f03b`, `C6.3 = 3809bfee`, `@verifier` PASS `#697`/`#712`) | `clippy -D warnings` 0 warnings, `stage7a-ci.sh` 5/5 PASS (`352` fast-CI tests), live loopback Reth `149/149` exact parity (`0` mismatches), Release Gate A (`215/215` recall, `158/162` waves, `packed_waves=31`, gross `58,092,561,023,781,510` [`+1.62%` vs `C5` / `+119.98%` vs TS], net `501,074,298,361,411`, bid `40,476,840,185,998,399`) & Gate B (`4/4` Wall1x `p50=78ms`/`max=81ms`, `candidate100ms=PASS`, `C08_PASS`, gross `2,810,993,833,407,802` / net `26,459,452,233,504` / bid `2,556,667,517,406,229`) PASS |
| **Post-Seal U3-1 (`C7`)** | 9-item 100% mathematically lossless latency & cutover optimization (`u3-enum-fast` `81e235e6`: delete dead `build_bloom_and_adj_overrides`/`overlay_cache`, startup-once `Arc<CompiledStaticGraph>`, dynamic `hot_pool_threads()` + strip nested `.install()` + thread-local `DeepTargetBounds` `f64` buffer reuse; `u3-revm-settle` `ced455dd`: 64-shard `ImmutableBytecodeCache` + drop dead `bc.hash_slow()` + `L0AccountOverride` cached `code_hash`, strictly block-scoped `BlockReadCache` below `L0Overlay` + reusable cooperative `RoTxUnsync` cursor, fused single-call `0x17` final REVM verification, dynamic `bulk_pool_threads()`; `u3-cutover-io` `30c21e68`: `PropAmmR2ProbeTableManager` single-compile dedup + startup WETH index + dependency-invalidated failed cache + `ProbeCommitPolicy::DeltaPatch`, loopback `no_gzip`/keep-alive typed `RpcGetLogsResponse` + adaptive MDBX tip backoff, zero-clone frame ingress + Drop-zeroizing `CachedSigner` typed `fast_sign` + HTTP `TCP_NODELAY`/keep-alive) | `u3-enum-fast` / `u3-revm-settle` / `u3-cutover-io` / `integrator-2` | `done` (2026-12-27, `C7` = `64564c77`, `@verifier` PASS `#724`) | `0` new `unsafe`, `0` `-C target-cpu=native`, `Cargo.lock` & `r3a.rs` & `C6.3` `dupsort_get_prefix` untouched, `clippy -D warnings` 0 warnings, `stage7a-ci.sh` 5/5 PASS (`366` fast-CI tests), release `stage3_4_unified_enum` **8/8 PASS** (178k cutover `963.9ms -> 267.7ms` [`3.6x`], 215-frame overlay `P50=0.766ms`), Release Gate A (`215/215`, `158/162`, **exact `0 wei` / `0 gas` line-by-line parity vs `C6.3`**) & Gate B (`4/4` Wall1x `eval_end p50=74ms/p90=79ms/max=79ms`, `profitable_r3a p50=29ms/max=33ms` [`-8ms` vs `C6.3`], `candidate100ms=PASS`, `C08_PASS`, exact `0 wei` parity vs `C6.3`), 58-block live dry-run (`post-u3-5mode-c7`: cutover p50 `646 -> 395ms` [`-38.9%`], cold-start `-39.5%`, `23` real waves verified `0 wei` on live Reth, `cgroup peak 8.24 GiB`), release binary `27M` SHA-256 `ef51feb353af84136dde5a5b45601aaf0a780cc3d59eef83b409db9e087ce547` |
| **Post-Seal Live SS Latency (`C8..C8.1`)** | 100% lossless live State-Stream latency fix across all 3 root causes (`ss-enum-6hop` `52af1113`: compact `live_tok_id` restoring `dense_cap=32` + `DeepRow` on 80k-token catalog, zero `pair_map` lookup + bidirectional `rem==2` in `populate_deep_successors`, per-block pure-`f64` `BaseDeepTargetBounds` + `O(dirty_overlay)` monotonic `DeltaBounds`, 5-hop seed wave + exact per-root `ub5(g.to -> u)`; `ss-r2-witness` `aeacb54c`: wire real `r2CacheHit`/`r2WitHit`/`r2Unwitnessed` telemetry, CSPRNG `HOP_DIAGNOSTIC_SLOT` storage-only `r2_only` override enabling `NativeWitnessQuoteCache` on deterministic `RuntimeHopFailed` reverts + per-stream witness mutexes, deduplicate `merge_r2_overrides_with_state_diff`, `StateStreamAddressIndex::from_ready_bundle`, per-worker `BlockCachedDirtyView` below `TrackingDb`; `ss-dual-dispatch` `a89d4931`: `R-20` per-stream single-frame non-looping `HOT_POOL` dispatch eliminating cross-stream serialization & blocking `BlockScan`, `R-29` strict 3-tier `StateStream > MevShare/Servo > BestEffortMempool` priority, clean `SIGTERM`/EOF drain guard, concurrent `canonical_frame_key` in `telemetry.rs`) + `C8.1` (`1595a961`, test-only crate-wide `HOT_POOL_TEST_LOCK`) | `ss-enum-6hop` / `ss-r2-witness` / `ss-dual-dispatch` / `integrator-2` | `done` (2026-12-27, `C8` = `deff85b8`, `C8.1` = `1595a961`, `@verifier` PASS `#751`) | `0` new `unsafe`, `0` `-C target-cpu=native`, `Cargo.lock` & `r3a.rs` & `C6.3` `dupsort_get_prefix` & `CancelCheckInspector` untouched, `clippy -D warnings` 0 warnings, `stage7a-ci.sh` 5/5 PASS (`379` fast-CI tests), release `stage3_4_unified_enum` **8/8 PASS** (`26.74s`: Stage 4.1 215-frame 6-hop `P50=34.93ms / P90=53.20ms / Max=96.86ms` [`4.30x` vs `C7`, `0/215` timeouts], Stage 4.4 `post_query=31.55ms`, 178k cutover `244.6ms` [`4.0x`]), Release Gate A (`215/215`, `158/162`, **exact `0 wei` parity vs `C7`**) & Gate B (`4/4` Wall1x `eval_end p50=64ms/p90=77ms/max=77ms`, `profitable_enum p50=24ms/max=35ms` [`-17ms` vs `C7`], `candidate100ms=PASS`, `C08_PASS`, exact `0 wei` parity vs `C7`), 61-block live dry-run (`post-c8-5mode`: `queueMs` `69/36 -> 2/2ms`, `r2CacheHit/WitHit 0 -> p50 130`, `eval_end p50 202 -> 102ms`, `first_ready p50 237 -> 182ms`, `12/12` waves verified `0 wei` on live Reth, `cgroup peak 8.52 GiB`), release binary `27M` SHA-256 `2491457f5822ce7474d1bf3bfcac027123d2957d4c91c0c64c9bb88b46c47d32` |
| **Post-Seal Concurrency & Single-Flight Hardening (`C9`)** | Concurrent safety, single-flight dedup, pure-rebuild speedup, and real telemetry across 4 disjoint branches + 3 cross-crate locks (`c9-wavesink-gates` `24bda0b4` + `mev-contracts`: make `WaveSink::submit_wave_with_context` required trait method with zero silent default, explicit forwarding on `PersistingBoundedSessionWaveSink` & `DryRunWaveSink`, new `stage5_6_gate_b_wall1x_async_shared_evaluator_parity` gate; `c9-enum-fast` `a99f0f48`: cancel/panic-safe `BaseDeepTargetBounds` single-flight in `closure.rs` + 100% pure deterministic `UnifiedEnumTable` allocation cleanup cutting 178k `compiled_static` `244.6ms -> 90.8ms`; `c9-core-dispatch` `8cc58c81` + `bootstrap.rs`: bounded per-source FIFO queues for `MevShare`/`Servo`/`MevBlocker`/`Claim` while preserving R-29 `PublicMempool` shedding, lock-checked `register_probes_for_block` wired into `SingleFlightBulkColdProbeCompiler`, monotonic zero-clone `Arc` `set_block_token_marks_arc`, async `AsyncOrderflowPayloadsWriter` for `payloads.jsonl`; `c9-eval-sf` `e77905f1`: single-flight `get_or_build_enum_table`, atomic monotonic `sync_compiler_token_marks` + `set_block_token_marks_arc`, single-flight + parallel cold `CycleTemplate` compilation eliminating 716–1223ms cold-template tail spikes, real `r3a_build_ms` & post-submit `total_ms` telemetry, dynamic `enum_threads = hot_pool_threads()`) | `c9-wavesink-gates` / `c9-enum-fast` / `c9-core-dispatch` / `c9-eval-sf` / `integrator-2` | `done` (2026-12-27, `C9` = `c9ea9c3c` on `feat/full-rust-rewrite`) | `0` new `unsafe`, `0` `-C target-cpu=native`, `Cargo.lock` & `r3a.rs` & `C6.3` `dupsort_get_prefix` & `CancelCheckInspector` untouched, `clippy -D warnings` 0 warnings, `mev-core --lib` 3/3 default-parallel PASS (`94/94`), `stage7a-ci.sh` 5/5 PASS (`391` fast-CI tests), release `stage3_4_unified_enum` **8/8 PASS** (isolated 178k `compiled_static=90.8ms` [`7.2x` vs cold, `2.7x` vs `C8`], `build_frame_overlay P50=0.539ms`, Stage 4.1 6-hop `P50=33.25ms / P90=48.79ms / Max=111.97ms`, `0/215` timeouts, `215/215` recall, `12/5 direct_in_28=215/215`), ALL 3 heavy release gates PASS (`Gate A` exact `0 wei` vs `C8`; `Gate B inline` `p50=49ms / max=65ms`, `within50=2/4`, `C08_PASS`; `Gate B async` exact `0 wei` vs inline, `p50=54ms / max=64ms`, `candidate100ms=PASS`), 63-block live dry-run (`post-c9-5mode`: `completed_eval 104 -> 599`, `p90 716 -> 227ms`, `first_ready p50 182 -> 159ms`, `27/27` live waves verified `0 wei` on live Reth, `C08_LIVE_PASS`, `cgroup peak 8.75 GiB`), release binary `27M` SHA-256 `8c4ae83bc19768d194a9692c6af89cb43d2a808aac5aa7e249a009ccfe253862` |
| **Post-Seal P0/P1 Hardening & Non-Blocking Cutover/Self-Heal/HTTP (`C10..C10.1`)** | 4 disjoint branches + 6 cross-crate hooks (`c10-submitter-async` `4ee25a3f`: opt-in non-blocking HTTP wave dispatch `<100 µs` sync sign+reserve -> async HTTP+finalize hook + 5s `Drop` drain wired in `bootstrap.rs`; `c10-enum-coop` `255dffaa`: `P0-3` Rayon-cooperative `BaseDeepTargetBounds` single-flight with `rayon::yield_now()` + immediate cancel wakeup; `c10-core-async` `853030f1`: TRUE non-blocking detached `BULK_POOL` self-heal `spawn_detached_self_heal_for_table`, atomic prebuilt `UnifiedEnumTable` via `commit_block_snapshot_with_enum_table`, `P0-4` async single-flight block cutover off Tokio `select!` + 3-tier orderflow throttling + real `enqueued_at_ms`, scoped pool-wide `rejected_pool_instance_keys_for_scope`; `c10-eval-fix` `2264f13c`: `P0-1` de-poisoned `seat_template_cache` + 4-tuple `(block_hash, graph_generation, edge_ids, tail)` isolation + `P0-02` tail dependency pinning, `P0-2` strict static public self-heal filter, `P0-3` Rayon-coop `get_or_build_enum_table_with_cancel` & `compile_or_coalesce_seat_template`, `P1-1` wired `extra_marks` + `incumbent_route_edge_ids` + `rejected_pool_instance_keys`, accurate `Preempted` vs `DeadlineOrAborted` attribution) + `C10.1` (`b57e8fee`: superseded cutover logged as `phase: "cutover-superseded"` for 100% unmodified `abc-live.ts:70` compatibility) | `c10-submitter-async` / `c10-enum-coop` / `c10-core-async` / `c10-eval-fix` / `integrator-2` | `done` (2026-12-27, `C10` = `fd59fb57`, `C10.1` = `b57e8fee`, `@verifier` PASS `#789`) | `0` new `unsafe`, `0` `-C target-cpu=native`, `Cargo.lock` & `r3a.rs` & `C6.3` `dupsort_get_prefix` & `CancelCheckInspector` untouched, `clippy -D warnings` 0 warnings, `mev-core --lib` 3/3 default-parallel PASS (`105/105`), `stage7a-ci.sh` 5/5 PASS (`408` fast-CI tests), release `stage3_4_unified_enum` **8/8 PASS** (Stage 4.1 6-hop `P50=33.64ms / P90=48.43ms / Max=102.16ms`, `215/215` recall, `12/5 direct_in_28=215/215`, `displaced=0`), ALL 3 heavy release gates PASS (`Gate A` **`160/162` waves [`+2` vs C9]**, `gross=61,737,432,079,580,788` [`+6.27%` vs C9 / `+133.78%` vs TS], `net=536,846,890,635,889` [`+7.14%` vs C9 / `+101.69%` vs TS], `bid=44,018,326,821,171,689` [`+8.75%` vs C9 / `+194.14%` vs TS]; `Gate B inline` `4/4` exact `0 wei`, `p50=47ms / max=61ms`, `within50=2/4`, `C08_PASS`; `Gate B async` `4/4` exact `0 wei` vs inline, `p50=60ms / max=73ms`, `candidate100ms=PASS`), 61-block (`62` cutovers) live dry-run (`post-c10-5mode`: `no_compiled_cycles=0`, `completed_eval>=300ms=0` [`max=278ms`], `cutover-event-loop-dispatch p50=0.607ms`, `11/28` [`39.3%`] profitable waves `<=100ms` [fastest `79ms`], `28/28` [`19` single + `9` live `0x16` packed] verified `0 wei` on live Reth, `cgroup peak 8.04 GiB`) |
| **Post-Seal Lossless End-to-End Latency (`C11`)** | 4 disjoint lossless latency branches + 19 wired merge hooks + all 6 independent code-audit fixes (`c11-enum` `6c572dc9`: zero-alloc Stage 4A/4B exact per-root `ub5` + per-`e0` unified parallel queue + `P0-05` task-queue memory accounting & `eff_threads∈{1,2,4,8}` determinism; `c11-revm` `cdc0e48c`: zero-Inspector reusable `R3aEvm` + per-frame `R3aFrameSession` reusing verified MDBX mode / `Arc<L0Overlay>` / `owner_eth_balance_wei` / `FrameReadSnapshot` across Coarse->Fine->Whale->Settlement, cancellable R2 dirty-edge execution with direct `CanonicalStateDiff` onto `L0Overlay` & partial witness preservation, `open_verified_batch_tx_for_{parent,latest_tip}`, `witness_matches_state_diff_prechecked` preserving strict `P0-01`/`P0-03` `fee_recipient` isolation; `c11-r2boot` `722d1bfc`: WS-cached `Arc<CanonicalStateDiff>` zero-reparse R2, unified single `NativeWitnessQuoteCache` [deleted duplicate `StreamWitnessQuoteCache`], static public USDT prefix preference with unquoted-public quoted-fallback edge fix, `open_verified_batch_tx_for_parent` on L0 pricing; `c11-core` `f60c8b9b`: persistent `mev-coord-*` threads eliminating Rayon LIFO stack-pinning, `P0-02` one-yield-per-block `BlockScan` deferral preventing continuous-overlap starvation, flat LPT+dedup R3a coarse/fine with `P0-01` per-seat `run_full_coarse_grid` preserving exact C10 4-chunk parity, lazy `WaveDependencyVersions` materialization, `P0-04` strictly dependency-ordered serial settlement on warm `R3aFrameSession`) | `c11-enum` / `c11-revm` / `c11-r2boot` / `c11-core` / `integrator-2` | `done` (2026-12-27, `C11` on `feat/full-rust-rewrite`) | `0` new `unsafe`, `0` `-C target-cpu=native`, `0` leftover `C11-MERGE-HOOK`, `Cargo.lock` & `C6.3` `dupsort_get_prefix` untouched, `P0-01`/`P0-03` `fee_recipient` intact, `clippy -D warnings` 0 warnings, 3/3 parallel `mev-revm` (`67/67`), 3/3 parallel `mev-core` (`117/117`), `mev-bin` (`31/31`), `stage7a-ci.sh` 5/5 PASS (`431` fast-CI tests), release `stage3_4_unified_enum` **8/8 PASS** (Stage 4.1 6-hop **`P50=12.12ms / P90=18.13ms / Max=41.27ms`** [`2.78x` vs C10], `215/215` recall, `12/5=215/215`, `displaced=0`, `hops=[11706,12156,12151,0,12147]`), ALL 3 heavy release gates **STRICT `0 WEI` PARITY vs C10** (`Gate A`: `160/162`, `61,737,432,079,580,788` / `536,846,890,635,889` / `44,018,326,821,171,689`; `Gate B inline`: `4/4` exact `0 wei`, **`p50=30ms / max=43ms`** [`4/4 <= 50ms`, `target50ms=PASS`], `C08_PASS`; `Gate B async`: `4/4` exact `0 wei` vs inline, **`p50=37ms / max=43ms`** [`4/4 <= 50ms`, `target50ms=PASS`]), release binary `28M` SHA-256 `c239ce5a2c6518b08910f62da077f105b619f8575ad7f80f7430ff3582fe2f63` |

---

## 3. Global `/rust-anything` Audit Findings: Dependency Gaps, Blockers & Unmapped Files

### 3.1 npm Dependencies Flagged by `rust-anything analyze --whole-app`

| npm Package | Units / Online Files | `analyze` Fit | Resolution in Pure-Rust Workspace |
|---|---:|---|---|
| `ethers` (`^6.13.0`) | 4 units / 164 online files | **`unknown`** | Fully decomposed across `alloy-primitives` (`Address::to_checksum`, `U256`, `B256`, `Bytes`, `keccak256`, `create2`), `alloy-dyn-abi` (**with `eip712` feature** for `declarative-runtime-evidence.ts:L93` `verifyTypedData`), `alloy-json-abi` (`Interface`/`Fragment`), `alloy-rlp` (`decodeRlp`), `secp256k1` (`recovery`, including EIP-7702 `verifyAuthorization` in `ethereum-block-activity.ts:L177`), and `reqwest` (`rustls-tls`, `gzip`, `stream`). Replaces `ethers.Wallet \| VoidSigner` with explicit `ExecutionSigner` enum. |
| `typescript` (`^5.5.0`) | 1 unit / 3 files | **`partial` (`oxc`)** | **NOT needed at online runtime.** Source audit verified `typescript` AST parsing is only invoked by offline build-time manifest tools (`build-family-capability-manifest.ts`, `build-ready-rule-bindings.ts`); online code (`family-capability-shadow.ts`) only has a TypeScript `import type` from `capability-content-hash.ts`. Do NOT add `oxc` to `Cargo.toml`. |
| `ws` (`^8.21.0`) | 1 unit / 1 file | `good` (`tokio-tungstenite`) | Already locked (`tokio-tungstenite 0.26` with `rustls-tls-webpki-roots` + `rustls` `ring`). |

### 3.2 Newly Discovered Missing Rust Crates & Required Feature Flags (Beyond the 6 Planned)

Beyond the 6 already planned R0-B crates (`alloy-dyn-abi`, `alloy-json-abi`, `reqwest`, `rusqlite`, `clap`, `arc-swap`), whole-app transitive audit of `node:*` built-ins and `ethers` APIs in online code requires locking:

| Crate / Feature | Priority | Exact Online Evidence |
|---|---|---|
| **`sha2`** (`0.10`) | **CRITICAL** | `node:crypto` `createHash("sha256")` called **118 times across 71 online files** (`l1FamilyFingerprint`, `runtimeInputEdgeSha256`, `programHash`, `continuationIdentity`, `sql-live-input` / `touch-bindings` / `claim-bindings` SHA-256 verification, `protocol-acceptance-receipt`). `alloy-primitives` provides Keccak-256 only, NOT SHA-256. |
| **`flate2`** (`1.x`) | **CRITICAL** | `node:zlib` `gzipSync`/`gunzipSync` used in **7 online files** (`victim-flight-recorder.ts`, `live-run-gap-report.ts`, `sql-edge-price-index.ts`, `witness-source-store.ts`, `gzip-json-rpc-provider.ts`, `production-startup-package.mjs`, `protocol-acceptance-test.ts`). |
| **`uuid`** (`features = ["v4"]`) | **CRITICAL** | `node:crypto` `randomUUID()` called **30 times across online files** (R-15 `replacementUuid` in bundle/relay channels, session IDs, atomic temp file names). |
| **`tokio` missing features: `"signal"`, `"rt-multi-thread"`, `"io-util"`** | **CRITICAL** | Legacy `listener/rust-enumerator/Cargo.toml` only enabled `["rt", "net", "time", "sync", "macros"]`. `"signal"` is required for Stage 6.5.4 ordered `SIGTERM` shutdown; `"rt-multi-thread"` and `"io-util"` are required for Tokio multi-worker runtime and Beacon SSE streaming. |
| **`reqwest` required features: `["rustls-tls", "gzip", "stream"]` (`default-features = false`)** | **CRITICAL** | Required for `gzip-json-rpc-provider.ts` compressed RPC payloads and Beacon SSE byte streams with zero OpenSSL linkage. |
| **`alloy-dyn-abi` required feature: `"eip712"`** | **CRITICAL** | Required for `listener/src/searcher/venues/declarative-runtime-evidence.ts:L93` `verifyTypedData(...)`. |
| **`indexmap`** (`features = ["serde"]`) | **HIGH** | Required to preserve JS Map/object insertion order where key ordering reaches canonical hashing/serialization (`canonical-value.ts`, `declarative-execution.ts`, `botvm-v4-dynamic-compiler.ts`). |
| **`chrono`** (`features = ["serde"]`) | **MEDIUM-HIGH** | Zero-panic ISO-8601 UTC formatting (`toISOString()`) and parsing across `live.log`, `state-stream-frames*.jsonl`, `gap-report-v2.json`, `orderflow-journal-close-receipt.json`. |
| **`regex`** | **MEDIUM** | Standard selector/hex/log pattern matching. **`fancy-regex` is NOT needed**: all 6 online lookaround sites (`ready-selector-census.ts:L127,L226`, `victim-evaluator.ts:L983`, `parquet-edge-touch-bindings.ts:L2449,L2766`, `live-dryrun-replay-cli.ts:L1437`) rewrite trivially into plain string/byte ops. |
| **`getrandom`** (or `rand`) | **LOW-MEDIUM** | 3 online `randomBytes` call sites (also transitively present via `uuid`/`ring`; declare explicitly if called directly). |

### 3.3 Audited `blocked` Sites & Shape Classification (`analyze-whole-app.json`)

- **Shape (`"server"` -> `"cli"`)**: `analyze --whole-app` detected `"server"` only due to 4 temporary `127.0.0.1` loopback HTTP proxy/caching helpers (`historical-victim-rpc.ts:L35`, `live-dryrun-replay-cli.ts:L1024,L1354`, `acceptance-batch-rpc.ts:L1316`, `state-backend.ts:L1592`) used to wrap Anvil/RPC forks. With in-process MDBX REVM, those loopback servers vanish; the true app shape is a 3-subcommand CLI binary (`live | replay | accept`).
- **Blocked dynamic code (27 sites in `listener/src/searcher/`)**:
  - Offline parquet/BigQuery UDFs (`parquet-trace-worker.mjs` `new Function`), offline discovery/funnel/parity/migration CLIs (`analyze-address-live-coverage.ts`, `analyze-selector-funnel.ts`, `parquet-trace-engine.ts`, `sql-incremental-window-cli.ts`, `ready-rule-migration-cli.ts`, `selector-discovery-parity-gate.ts`, `selector-parity-physical-exclusion.ts`, `selector-source-call-witness.ts`, `universe-rebuild-{probe,startup}-cli.ts`, `blockscan-trace-shadow-worker.ts`) remain outside the online hot path.
  - Online dynamic imports (`venues/production-families/loader.ts:L147`, `production-startup-package.mjs:L66`, `runtime/sql-ready-builder.ts:L239`, `live-dryrun-replay-cli.ts:L2959,L6953`) are fixed-target module loaders replaced in Rust by static modules + declarative JSON loading in `mev-selector-vm`.

### 3.4 Newly Discovered Unmapped Online TS Files Outside Initial Scope (29 + 2 = 31 Files)

Transitive import tracing of `main.ts`, `live-dryrun-replay-cli.ts`, and `protocol-acceptance-{cli,test}.ts` uncovered **29 runtime-imported files** outside `(listener/src/searcher/**, listener/src/shared/executor/**, listener/src/adapters/runtime-amount-program.ts)` PLUS **2 `accept` entrypoint files** inside `listener/src/searcher/test/` (excluded by `**/test/**`). **All 31 are now explicitly mapped in Section 5 below (0 orphans)**:
- **Wave R2 (`crates/mev-core/src/pricing/`)**: `shared/state/{alchemy-rpc-meter,ethereum-block-activity,state-backend}.ts`, `shared/rpc/{execution-error-classifier,gzip-json-rpc-provider}.ts` (5 files)
- **Wave R3 (`crates/mev-botvm/`)**: `adapters/{actual-amount-flow,adapter-descriptors,assert-balance,erc20,index,registry,wrap}.ts`, `shared/adapters/index.ts`, `shared/compiler/{compiler,encoder}.ts`, `shared/constants/addresses.ts`, `shared/types/plan.ts`, `listener/src/{compiler,encoder,types}.ts` (15 files)
- **Wave R3 (`crates/mev-core/src/accept/`)**: `searcher/test/protocol-acceptance-cli.ts`, `searcher/test/protocol-acceptance-test.ts` (2 files)
- **Wave R4 (`crates/mev-core/src/{sizing,settlement}/`)**: `shared/coinbase-bribe.ts`, `shared/profit-mode.ts` (2 files)
- **Wave R4 (`crates/mev-submitter/`)**: `shared/{bounded-live-session,builder-observations,fast-native-signer,pinned-wallet-balance,submission-fees,submission-followup}.ts`, `listener/src/submitter.ts` (7 files)

> **Offline-half boundary note**: `parquet-edge-touch-bindings.ts`, `sql-ready-builder.ts`, and `strict-ready-runtime.ts` are imported by `live` ONLY for their read-only sealed artifact loaders (`sql-live-input.json`, `touch-bindings` JSON, Ready packages); their offline builder halves (`colab-*`, `parquet-trace-*`, `parquet-dql-cli.ts`, `sql-incremental-*`, `universe-rebuild-*`) stay offline TS and are NOT ported to Rust.

---

## 4. `/rust-anything` Pure-Unit Roster Per Wave (ADR-010, Local Layer)

Every pure unit below executes: `thin zero-logic adapter.ts` -> `bridge --end-state scaffold` -> `record --pin-clock --inputs <Stage 0>` -> `core.rs` (zero-JSON typed) + `port.rs` -> `diff N/N -> fuzz --keep -> gate` (merge **`core.rs` only**):

| Wave | Target Crate | Pure Deterministic Units for `/rust-anything gate` | State |
|---|---|---|---|
| **Wave R1** | `crates/mev-selector-vm/` | `adapter-request-program.ts` (RequestProgram IR), `declarative-execution.ts` (dynamic ABI/error codecs), `declarative-values.ts` (value/create2/packed-keccak evaluator), `call-tree-pool-folding.ts` (pool folding), `identity.ts` + `canonical-value.ts` (`l1FamilyFingerprint` / `semanticDigest` / `programHash`) | `done` (`5/5` gate PASS: `6,779/6,779` recorded, `54,118/54,118` fuzz, `2,677/2,677` held-out, `116/116` canary) |
| **Wave R2** | `crates/mev-core/src/pricing/` | `blockscan-effective-mid.ts` (partial-fill `<99%` filter & rational token-to-WETH math), `blockscan-live-continuation.ts` (binary delta codec & `continuationIdentity` SHA-256), `shared/state/ethereum-block-activity.ts` (EIP-7702 authorization RLP/sig recovery) | `done` (`3/3` gate PASS: `4,420/4,420` recorded, `7,056/7,056` fuzz, `90/90` canary, `1,677/1,677` held-out) |
| **Wave R3** | `crates/mev-botvm/` | `shared/executor/amount-rounding.ts`, `shared/executor/botvm-static-lowering.ts`, `shared/executor/botvm-v4-dynamic-compiler.ts` (pure bytecode lowering & offset calculation), `adapters/runtime-amount-program.ts`, `listener/src/encoder.ts` | `done` (`5/5` gate PASS: `14,479/14,479` recorded, `51,413/51,413` fuzz, `234/234` canary, `5,452/5,452` held-out) |
| **Wave R4** | `crates/mev-core/src/{sizing,settlement}/`, `crates/mev-submitter/` | `shared/coinbase-bribe.ts` (`coinbase_bribe.rs`, `0x17` formula), `execution/execution-settlement.ts` (`execution_settlement.rs`), `execution/disjoint-cycle-packer.ts` (`disjoint_cycle_packer.rs`), `shared/submission-fees.ts` + `execution/bundle-router.ts` (`fees_core.rs`), 4-channel EIP-1559 RLP / JSON-RPC wire encoders (`wire_core.rs`) | `done` (`5/5` gate PASS: `17,030/17,030` recorded, `61,198/61,198` fuzz, `257/257` canary, `6,368/6,368` held-out; 0 `--accept-*` flags) |

*(Existing 76k-line pure-Rust bases in `mev-revm`, `mev-graph-enum`, `mev-core`, `mev-streams`, `mev-submitter` — including `econ_rules.rs`, `deadline_grid_abi.rs`, `state_stream_codec.rs`, `fast_sign.rs` — already passed Wave A–C `/rust-anything` gates and migrate directly in Wave R0-B.)*

---

## 5. Complete Module-to-Crate Migration Map (All 754 Files — 0 Orphans)

Reachability legend: `L` = live (`main.ts`), `R` = replay (`live-dryrun-replay-cli.ts`), `A` = accept (`protocol-acceptance-{cli,test}.ts`), `-` = dynamically loaded / auxiliary / offline.

### 5.1 Summary by Target Crate / Disposition

| Wave | Target Crate / Path | Owner Role | Files | Total Lines | State |
|---|---|---|---:|---:|---|
| **Wave R1** | `crates/mev-selector-vm/` | `w1-selector-vm` | 373 | 85,367 | `done` (`ebd04e93`) |
| **Wave R1** | `crates/mev-core/src/{ready,touch}/` | `w1-touch-ready` | 46 | 24,001 | `done` (`349bebf5`) |
| **Wave R1->R4** | `crates/mev-bin/` | `w1-bin-telemetry / w4-telemetry-bin / integrator-2` | 3 | 9,885 | `done` (`b8b4e8fa` + R4 wiring) |
| **Wave R1->R4** | `crates/mev-core/src/telemetry/` | `w1-bin-telemetry / w4-telemetry-bin` | 14 | 18,467 | `done` (`b8b4e8fa`) |
| **Wave R2** | `crates/mev-core/src/pricing/` | `w2-l0-pricing` | 51 | 33,663 | `done` (`d5b4d4c5`) |
| **Wave R2** | `crates/mev-core/src/r2_overlay/` | `w2-r2-overlay` | 33 | 36,052 | `done` (`8c654a49`) |
| **Wave R2** | `crates/mev-streams/src/block_feed/` | `w2-block-feeds` | 4 | 1,452 | `done` (`e460c160`) |
| **Wave R3** | `crates/mev-graph-enum/` | `w3-graph-enum` | 31 | 18,440 | `done` (`469dcbfb`) |
| **Wave R3** | `crates/mev-botvm/` | `w3-botvm` | 33 | 12,490 | `done` (`93c9c7cd`/`396a22d2`) |
| **Wave R3** | `crates/mev-core/src/accept/` | `w3-accept-core` | 31 | 25,700 | `done` (`787941f8`/`a5d1e65c`) |
| **Wave R4** | `crates/mev-core/src/{sizing,settlement}/` (+ `evaluator.rs`; `hot_pipeline.rs` deleted) | `w4-sizing-settle / integrator-2` | 28 | 15,582 | `done` (`5a420586` + R4 wiring) |
| **Wave R4** | `crates/mev-streams/src/orderflow/` | `w4-orderflow-core` | 17 | 14,258 | `done` (`999c8c46`) |
| **Wave R4** | `crates/mev-submitter/` | `w4-submitter-safety` | 18 | 9,111 | `done` (`a993790c`) |
| **Stage 2 (`C2`)** | `retired-napi-bridge` + online TS purge (`listener/rust-enumerator/`, `listener/revm-sim/`, online `listener/src/**`) | `w4c-purge-ts` | 4 (+ online TS) | 8,061 | `deleted early in Stage 2 (C2)` |
| **Offline / Keep-TS** | `offline-discovery-tooling` (strictly preserved: `venues/selector-native/**`, `colab-warm-pool.ts`, `colab-a100-runner.ts`, `parquet-trace-engine.ts`, `parquet-trace-worker.mjs`, `live-conversion-physics.mjs`, `physical-non-conversion-core.mjs`, `sql-incremental-merge.ts`, `blockscan-bigquery-activity.ts`, `blockscan-touched-state.ts`, `listener/scripts/{colab-warm-pool,start-colab-a100,stop-colab-a100}.sh`, `listener/package*.json`) | `offline-boundary` | 68 (strict offline subset kept) | 41,331 | `out-of-scope (offline TS boundary)` |
| **TOTAL** | **All scoped + runtime-imported online files (0 orphans)** | — | **754** | **353,860** | — |

### 5.2 Exhaustive File Assignment Roster (754 / 754 Files)

#### `crates/mev-selector-vm/` — Wave R1 (`w1-selector-vm`, 373 files, 85,367 lines)

| Source File | Lines | Entry Reach |
|---|---:|---|
| `listener/src/searcher/adapter-credit-runtime.ts` | 1453 | `L/R/A` |
| `listener/src/searcher/adapter-family-catalog-publication.ts` | 2684 | `L/R/A` |
| `listener/src/searcher/adapter-family-discovery-checkpoint.ts` | 1207 | `L/R/A` |
| `listener/src/searcher/adapter-family-discovery-continuity-composition.ts` | 250 | `-` |
| `listener/src/searcher/adapter-family-discovery-inventory-enumerator.ts` | 76 | `-` |
| `listener/src/searcher/adapter-family-discovery-inventory-writer.ts` | 111 | `-` |
| `listener/src/searcher/adapter-family-exact-quote-cache.ts` | 536 | `L/R/A` |
| `listener/src/searcher/adapter-family-graph-runtime.ts` | 554 | `L/R/A` |
| `listener/src/searcher/adapter-family-lifecycle-content-cache.ts` | 369 | `L/R/A` |
| `listener/src/searcher/adapter-family-observation-shadow-ingress.ts` | 2043 | `-` |
| `listener/src/searcher/adapter-family-paired-live.ts` | 2482 | `-` |
| `listener/src/searcher/adapter-family-shadow-catalog-publication.ts` | 1685 | `L/R/A` |
| `listener/src/searcher/adapter-family-snapshot-inventory-closure.ts` | 1314 | `L/R/A` |
| `listener/src/searcher/adapter-funding-runtime.ts` | 932 | `L/R/A` |
| `listener/src/searcher/adapter-request-observation.ts` | 21 | `L/R/A` |
| `listener/src/searcher/adapter-runtime-coordinator.ts` | 1318 | `L/R/A` |
| `listener/src/searcher/adapter-work-intent.ts` | 1197 | `L/R/A` |
| `listener/src/searcher/generated/production-family-entries.generated.ts` | 358 | `L/R/A` |
| `listener/src/searcher/generated/selector-execution-families.generated.ts` | 180 | `-` |
| `listener/src/searcher/identity-asset-metadata.ts` | 100 | `L/R/A` |
| `listener/src/searcher/observed-call-bootstrap-context.ts` | 135 | `-` |
| `listener/src/searcher/observed-call-evidence.ts` | 352 | `-` |
| `listener/src/searcher/observed-call-probes.ts` | 195 | `-` |
| `listener/src/searcher/physical-non-conversion-core.mjs` | 1 | `-` |
| `listener/src/searcher/production-family-startup-manifest.ts` | 110 | `L` |
| `listener/src/searcher/reth-adapter-work-runtime.ts` | 1821 | `-` |
| `listener/src/searcher/strict-catalog-consumer-diagnostic.ts` | 68 | `-` |
| `listener/src/searcher/strict-central-adapter-runtime.ts` | 1171 | `L/R/A` |
| `listener/src/searcher/strict-current-runtime-coordinator.ts` | 2573 | `L/R/A` |
| `listener/src/searcher/strict-edge-collection-policy.ts` | 34 | `L/R/A` |
| `listener/src/searcher/strict-execution-projection.ts` | 137 | `-` |
| `listener/src/searcher/strict-family-lifecycle-runner.ts` | 78 | `L/R/A` |
| `listener/src/searcher/strict-identity-attestation.ts` | 1000 | `-` |
| `listener/src/searcher/strict-production-family-declarations.ts` | 632 | `L/R/A` |
| `listener/src/searcher/strict-production-runtime-session.ts` | 2945 | `L/R/A` |
| `listener/src/searcher/strict-ready-graph-view.ts` | 187 | `L/R/A` |
| `listener/src/searcher/strict-ready-runtime.ts` | 89 | `L/R/A` |
| `listener/src/searcher/strict-solver-consumer.ts` | 88 | `-` |
| `listener/src/searcher/strict-universe-source-fingerprints.ts` | 150 | `-` |
| `listener/src/searcher/venues/adapter-amount-rejection.ts` | 7 | `L/R/A` |
| `listener/src/searcher/venues/adapter-family-identifiers.ts` | 37 | `L/R/A` |
| `listener/src/searcher/venues/adapter-family-plugin.ts` | 5465 | `L/R/A` |
| `listener/src/searcher/venues/adapter-family-registry.ts` | 1437 | `L/R/A` |
| `listener/src/searcher/venues/adapter-family-runtime.ts` | 6388 | `L/R/A` |
| `listener/src/searcher/venues/adapter-request-failure.ts` | 19 | `L/R/A` |
| `listener/src/searcher/venues/adapter-request-program.ts` | 2076 | `L/R/A` |
| `listener/src/searcher/venues/address-discovery.ts` | 37 | `-` |
| `listener/src/searcher/venues/address-fast.ts` | 52 | `L/R/A` |
| `listener/src/searcher/venues/address-surface-nomination.ts` | 97 | `L/R/A` |
| `listener/src/searcher/venues/admission.ts` | 22 | `L/R/A` |
| `listener/src/searcher/venues/badger-sett-withdraw-math.ts` | 275 | `-` |
| `listener/src/searcher/venues/blockscan-state-capability.ts` | 1743 | `L/R/A` |
| `listener/src/searcher/venues/blockscan-state-shared.ts` | 406 | `L/R/A` |
| `listener/src/searcher/venues/call-tree-pool-folding.ts` | 944 | `R` |
| `listener/src/searcher/venues/candidate-pool-identity.ts` | 40 | `L/R/A` |
| `listener/src/searcher/venues/canonical-value.ts` | 141 | `L/R/A` |
| `listener/src/searcher/venues/capability.ts` | 245 | `L/R/A` |
| `listener/src/searcher/venues/capture-materialization.ts` | 656 | `L/R/A` |
| `listener/src/searcher/venues/compound-ctoken-math.ts` | 154 | `-` |
| `listener/src/searcher/venues/curve-assets.ts` | 26 | `L/R/A` |
| `listener/src/searcher/venues/curve-state-codec.ts` | 121 | `L/R/A` |
| `listener/src/searcher/venues/curve-underlying.ts` | 519 | `L/R/A` |
| `listener/src/searcher/venues/declarative-byte-layout.ts` | 96 | `L/R/A` |
| `listener/src/searcher/venues/declarative-bytecode.ts` | 171 | `L/R/A` |
| `listener/src/searcher/venues/declarative-call-codec.ts` | 305 | `L/R/A` |
| `listener/src/searcher/venues/declarative-callback-frames.ts` | 510 | `L/R/A` |
| `listener/src/searcher/venues/declarative-callback.ts` | 239 | `L/R/A` |
| `listener/src/searcher/venues/declarative-claim-proof.ts` | 627 | `L/R/A` |
| `listener/src/searcher/venues/declarative-conversion-admission.ts` | 222 | `-` |
| `listener/src/searcher/venues/declarative-credit-domain.ts` | 335 | `L/R/A` |
| `listener/src/searcher/venues/declarative-definition.ts` | 59 | `-` |
| `listener/src/searcher/venues/declarative-discovery.ts` | 648 | `-` |
| `listener/src/searcher/venues/declarative-event-codec.ts` | 79 | `L/R/A` |
| `listener/src/searcher/venues/declarative-execution.ts` | 1508 | `L/R/A` |
| `listener/src/searcher/venues/declarative-identity.ts` | 126 | `-` |
| `listener/src/searcher/venues/declarative-immutable-topology.ts` | 250 | `L/R/A` |
| `listener/src/searcher/venues/declarative-immutable.ts` | 57 | `L/R/A` |
| `listener/src/searcher/venues/declarative-instance-evidence.ts` | 57 | `L/R/A` |
| `listener/src/searcher/venues/declarative-math.ts` | 51 | `L/R/A` |
| `listener/src/searcher/venues/declarative-modules.ts` | 134 | `L/R/A` |
| `listener/src/searcher/venues/declarative-multicall-proof.ts` | 29 | `L/R/A` |
| `listener/src/searcher/venues/declarative-mutation-key.ts` | 132 | `-` |
| `listener/src/searcher/venues/declarative-nomination.ts` | 68 | `L/R/A` |
| `listener/src/searcher/venues/declarative-oracle-victim.ts` | 168 | `-` |
| `listener/src/searcher/venues/declarative-pricing-projection.ts` | 56 | `L/R/A` |
| `listener/src/searcher/venues/declarative-protocol-domain.ts` | 19 | `-` |
| `listener/src/searcher/venues/declarative-quote-proof.ts` | 368 | `L/R/A` |
| `listener/src/searcher/venues/declarative-read-flow.ts` | 227 | `L/R/A` |
| `listener/src/searcher/venues/declarative-recent-call-nomination.ts` | 54 | `-` |
| `listener/src/searcher/venues/declarative-runtime-evidence.ts` | 191 | `L/R/A` |
| `listener/src/searcher/venues/declarative-runtime-math.ts` | 164 | `L/R/A` |
| `listener/src/searcher/venues/declarative-simulation.ts` | 201 | `L/R/A` |
| `listener/src/searcher/venues/declarative-swap-domain.ts` | 299 | `L/R/A` |
| `listener/src/searcher/venues/declarative-trial-state.ts` | 192 | `-` |
| `listener/src/searcher/venues/declarative-types.ts` | 167 | `-` |
| `listener/src/searcher/venues/declarative-value-validation.ts` | 237 | `L/R/A` |
| `listener/src/searcher/venues/declarative-values.ts` | 329 | `L/R/A` |
| `listener/src/searcher/venues/declarative-variant.ts` | 171 | `-` |
| `listener/src/searcher/venues/declarative-verified-getter-decode.ts` | 82 | `L/R/A` |
| `listener/src/searcher/venues/family-capability-catalog.ts` | 765 | `L/R/A` |
| `listener/src/searcher/venues/family-capability-shadow.ts` | 584 | `L/R/A` |
| `listener/src/searcher/venues/family-owned-action.ts` | 342 | `L/R/A` |
| `listener/src/searcher/venues/funding-capability.ts` | 251 | `L/R/A` |
| `listener/src/searcher/venues/goldx-math.ts` | 62 | `-` |
| `listener/src/searcher/venues/identity.ts` | 1298 | `L/R/A` |
| `listener/src/searcher/venues/landed-event-registry.ts` | 603 | `L/R/A` |
| `listener/src/searcher/venues/landed-event-scanner.ts` | 80 | `-` |
| `listener/src/searcher/venues/landed-pool-discovery.ts` | 1853 | `L/R/A` |
| `listener/src/searcher/venues/landed-pool-shared-identity.ts` | 682 | `L/R/A` |
| `listener/src/searcher/venues/mid-readers.ts` | 324 | `L/R/A` |
| `listener/src/searcher/venues/mutation-index.ts` | 71 | `-` |
| `listener/src/searcher/venues/observed-call-runtime.ts` | 177 | `-` |
| `listener/src/searcher/venues/observed-call-template.ts` | 231 | `-` |
| `listener/src/searcher/venues/observed-execution-discovery.ts` | 125 | `-` |
| `listener/src/searcher/venues/observed-execution-mutation.ts` | 75 | `L/R/A` |
| `listener/src/searcher/venues/observed-execution-owner.ts` | 138 | `-` |
| `listener/src/searcher/venues/observed-execution-schema.ts` | 76 | `-` |
| `listener/src/searcher/venues/peapods-math.ts` | 139 | `-` |
| `listener/src/searcher/venues/pool-adapter-policy.ts` | 45 | `L/R/A` |
| `listener/src/searcher/venues/production-families/activation.ts` | 57 | `L/R/A` |
| `listener/src/searcher/venues/production-families/loader.ts` | 382 | `L/R/A` |
| `listener/src/searcher/venues/production-families/tracked-sources.ts` | 70 | `L/R/A` |
| `listener/src/searcher/venues/production-family-composition.ts` | 157 | `L/R/A` |
| `listener/src/searcher/venues/production-infra-actions.ts` | 39 | `L/R/A` |
| `listener/src/searcher/venues/production-pool-log-scopes.ts` | 771 | `L/R/A` |
| `listener/src/searcher/venues/production-verified-actors.ts` | 5 | `L/R/A` |
| `listener/src/searcher/venues/psm-math.ts` | 145 | `-` |
| `listener/src/searcher/venues/recent-log-lookup.ts` | 69 | `-` |
| `listener/src/searcher/venues/registry-ids.ts` | 141 | `L/R/A` |
| `listener/src/searcher/venues/route-family-manifest.ts` | 87 | `-` |
| `listener/src/searcher/venues/route-immutable-binding.ts` | 174 | `L/R/A` |
| `listener/src/searcher/venues/route-instance-availability.ts` | 22 | `L/R/A` |
| `listener/src/searcher/venues/route-instance-identity.ts` | 305 | `L/R/A` |
| `listener/src/searcher/venues/route-leg-adapter.ts` | 681 | `L/R/A` |
| `listener/src/searcher/venues/route-leg-registry.ts` | 337 | `L/R/A` |
| `listener/src/searcher/venues/route-observation-identity.ts` | 27 | `L/R/A` |
| `listener/src/searcher/venues/route-state-resources.ts` | 53 | `L/R/A` |
| `listener/src/searcher/venues/runtime-execution.ts` | 64 | `L/R/A` |
| `listener/src/searcher/venues/selector-discovery-rule-hash.ts` | 100 | `L/R/A` |
| `listener/src/searcher/venues/selector-execution-evidence.ts` | 188 | `L/R/A` |
| `listener/src/searcher/venues/selector-execution-keys.ts` | 242 | `L/R/A` |
| `listener/src/searcher/venues/selector-execution-observation.ts` | 137 | `L/R/A` |
| `listener/src/searcher/venues/selector-family-call-folding.ts` | 145 | `R` |
| `listener/src/searcher/venues/selector-family-definition.ts` | 35 | `L/R/A` |
| `listener/src/searcher/venues/selector-family-module.ts` | 66 | `L/R/A` |
| `listener/src/searcher/venues/selector-native/paid-ranking-contract.ts` | 8 | `L/R/A` |
| `listener/src/searcher/venues/selector-native/paid-ranking-registry.ts` | 10 | `L/R/A` |
| `listener/src/searcher/venues/selector-native/selector-022c0d9f-family/historical-ranking.ts` | 45 | `L/R/A` |
| `listener/src/searcher/venues/selector-native/selector-48c89491-family/historical-ranking.ts` | 56 | `L/R/A` |
| `listener/src/searcher/venues/selector-native-claim-discovery.ts` | 98 | `L/R/A` |
| `listener/src/searcher/venues/selector-native-claim.ts` | 442 | `L/R/A` |
| `listener/src/searcher/venues/selector-native-credit-definition.ts` | 84 | `L/R/A` |
| `listener/src/searcher/venues/selector-native-credit.ts` | 329 | `L/R/A` |
| `listener/src/searcher/venues/selector-native-definition.ts` | 1612 | `L/R/A` |
| `listener/src/searcher/venues/selector-native-discovery.ts` | 342 | `L/R/A` |
| `listener/src/searcher/venues/selector-native-edge-price.ts` | 175 | `L/R/A` |
| `listener/src/searcher/venues/selector-native-execution-param-plan.ts` | 320 | `L/R/A` |
| `listener/src/searcher/venues/selector-native-family.ts` | 275 | `L/R/A` |
| `listener/src/searcher/venues/selector-native-funding-definition.ts` | 402 | `L/R/A` |
| `listener/src/searcher/venues/selector-native-funding.ts` | 281 | `L/R/A` |
| `listener/src/searcher/venues/selector-native-math.ts` | 36 | `L/R/A` |
| `listener/src/searcher/venues/selector-native-pricing-activity.ts` | 193 | `L/R/A` |
| `listener/src/searcher/venues/selector-native-runtime.ts` | 419 | `L/R/A` |
| `listener/src/searcher/venues/selector-native-sql-live-binding.ts` | 65 | `L/R/A` |
| `listener/src/searcher/venues/selector-native-sql-live-materializer.ts` | 296 | `L/R/A` |
| `listener/src/searcher/venues/selector-native-sql-param-guard.ts` | 41 | `L/R/A` |
| `listener/src/searcher/venues/selector-native-sql-param-hints.ts` | 237 | `L/R/A` |
| `listener/src/searcher/venues/selector-native-sql-trial.ts` | 299 | `L/R/A` |
| `listener/src/searcher/venues/selector-program-bindings.ts` | 463 | `L/R/A` |
| `listener/src/searcher/venues/selector-program-role.ts` | 76 | `L/R/A` |
| `listener/src/searcher/venues/selector-source-call-witness-seal.ts` | 75 | `L/R/A` |
| `listener/src/searcher/venues/selector-source-call-witness.ts` | 135 | `L/R/A` |
| `listener/src/searcher/venues/selector-source-graph.ts` | 86 | `L/R/A` |
| `listener/src/searcher/venues/selector-source-identity-seal.ts` | 131 | `L/R/A` |
| `listener/src/searcher/venues/selector-source-identity.ts` | 436 | `L/R/A` |
| `listener/src/searcher/venues/selector-source-issued-route.ts` | 243 | `L/R/A` |
| `listener/src/searcher/venues/selector-source-parameters.ts` | 38 | `L/R/A` |
| `listener/src/searcher/venues/selector-sql-call-witness.ts` | 63 | `L/R/A` |
| `listener/src/searcher/venues/selector-sql-pair-shape.ts` | 275 | `L/R/A` |
| `listener/src/searcher/venues/self-burn-native-math.ts` | 92 | `-` |
| `listener/src/searcher/venues/settlement-asset-ranking-activity.ts` | 24 | `L/R/A` |
| `listener/src/searcher/venues/sql-edge-price-log-scopes.ts` | 194 | `L/R/A` |
| `listener/src/searcher/venues/staked-usdat-math.ts` | 69 | `-` |
| `listener/src/searcher/venues/strict-catalog-registry-projection.ts` | 1240 | `L/R/A` |
| `listener/src/searcher/venues/swap-family-inventory.ts` | 181 | `-` |
| `listener/src/searcher/venues/swap-observation.ts` | 342 | `L/R/A` |
| `listener/src/searcher/venues/token-transfer-semantics/btb-bear.ts` | 27 | `-` |
| `listener/src/searcher/venues/token-transfer-semantics/index.ts` | 35 | `-` |
| `listener/src/searcher/venues/tx-evidence-nomination.ts` | 231 | `-` |
| `listener/src/searcher/venues/v2-lineage.ts` | 239 | `L/R/A` |
| `listener/src/searcher/venues/v4-pool-key.ts` | 104 | `L/R/A` |
| `listener/src/searcher/venues/victim-model-registry.ts` | 180 | `L/R/A` |
| `listener/src/searcher/venues/victim-runtime-capability.ts` | 102 | `L/R/A` |
| `listener/src/searcher/venues/victim-runtime-policy.ts` | 183 | `-` |
| `listener/src/searcher/venues/victim-runtime-shared.ts` | 105 | `-` |
| `listener/src/searcher/venues/victim-runtime-supervisor.ts` | 103 | `-` |
| `listener/src/searcher/venues/production-families/selector-*.production.ts` (**177** uniform family stubs: `selector-00aeef8a.production.ts` .. `selector-fea53be1.production.ts`) | 1239 | `L/R/A` |

#### `crates/mev-core/src/{ready,touch}/` — Wave R1 (`w1-touch-ready`, 46 files, 24,001 lines)

| Source File | Lines | Entry Reach |
|---|---:|---|
| `listener/src/searcher/blockscan-touched-state.ts` | 1316 | `L/R/A` |
| `listener/src/searcher/claim/claim-candidate-source.ts` | 642 | `L/R/A` |
| `listener/src/searcher/claim/claim-registry.ts` | 407 | `L/R/A` |
| `listener/src/searcher/claim/claim-surplus-reader.ts` | 413 | `L/R/A` |
| `listener/src/searcher/claim/claim-touch-bindings.ts` | 1517 | `L/R/A` |
| `listener/src/searcher/force-include.ts` | 181 | `L/R` |
| `listener/src/searcher/parquet-edge-touch-bindings.ts` | 4844 | `L/R/A` |
| `listener/src/searcher/planner/planner.ts` | 915 | `L/R/A` |
| `listener/src/searcher/planner/token-graph.ts` | 509 | `L/R/A` |
| `listener/src/searcher/pool-activity-selection.ts` | 33 | `-` |
| `listener/src/searcher/pool-registry-key.ts` | 69 | `L/R/A` |
| `listener/src/searcher/pool-registry-merge.ts` | 35 | `-` |
| `listener/src/searcher/pool-universe-arb-relevance.ts` | 76 | `-` |
| `listener/src/searcher/pool-universe.ts` | 672 | `L/R/A` |
| `listener/src/searcher/producer-generation-freeze.ts` | 13 | `-` |
| `listener/src/searcher/production-startup-package.mjs` | 2695 | `L/R/A` |
| `listener/src/searcher/ready-candidate-processing.ts` | 131 | `L/R/A` |
| `listener/src/searcher/ready-input-reconciliation.ts` | 140 | `L/R/A` |
| `listener/src/searcher/ready-proof-simulation.ts` | 90 | `-` |
| `listener/src/searcher/ready-rpc-throttle.ts` | 222 | `L/R/A` |
| `listener/src/searcher/ready-rule-bindings.ts` | 123 | `L/R/A` |
| `listener/src/searcher/ready-selector-candidate-pattern.ts` | 26 | `-` |
| `listener/src/searcher/ready-selector-census.ts` | 289 | `L/R/A` |
| `listener/src/searcher/ready-selector-coverage.ts` | 210 | `L/R/A` |
| `listener/src/searcher/ready-selector-edges.ts` | 144 | `-` |
| `listener/src/searcher/ready-transaction-input.ts` | 303 | `-` |
| `listener/src/searcher/ready-univ4-pool-key-reuse.ts` | 58 | `-` |
| `listener/src/searcher/runtime/sql-ready-builder.ts` | 1729 | `L/R/A` |
| `listener/src/searcher/sql-claim-tables.ts` | 930 | `L/R/A` |
| `listener/src/searcher/sql-edge-live-producer.ts` | 459 | `L/R/A` |
| `listener/src/searcher/sql-execution-selectors.ts` | 32 | `L/R/A` |
| `listener/src/searcher/sql-live-intake.ts` | 812 | `L/R/A` |
| `listener/src/searcher/sql-live-selected-authority.ts` | 765 | `L/R/A` |
| `listener/src/searcher/sql-live-tables.ts` | 112 | `L/R/A` |
| `listener/src/searcher/sql-live-witness-transport.ts` | 17 | `-` |
| `listener/src/searcher/sql-oracle-touch-dependencies.ts` | 2205 | `L/R/A` |
| `listener/src/searcher/sql-pool-leg-resolver.ts` | 402 | `L/R/A` |
| `listener/src/searcher/sql-pool-touch-counts.ts` | 77 | `L/R/A` |
| `listener/src/searcher/sql-selector-startup-check.ts` | 70 | `L/R/A` |
| `listener/src/searcher/sql-source-identity-storage.ts` | 24 | `-` |
| `listener/src/searcher/sql-trial-variant.ts` | 15 | `L/R/A` |
| `listener/src/searcher/startup-dex-identity-retry.ts` | 21 | `-` |
| `listener/src/searcher/startup-pool-reconciliation.ts` | 71 | `-` |
| `listener/src/searcher/startup-prefix-failure.ts` | 34 | `L/R/A` |
| `listener/src/searcher/templates/constraints.ts` | 33 | `L/R/A` |
| `listener/src/searcher/templates/path-template.ts` | 120 | `L/R/A` |

#### `crates/mev-bin/` — Wave R1->R4 (`w1-bin-telemetry / w4-telemetry-bin`, 3 files, 9,885 lines)

| Source File | Lines | Entry Reach |
|---|---:|---|
| `listener/src/searcher/live-dryrun-replay-cli.ts` | 8293 | `R` |
| `listener/src/searcher/main.ts` | 1164 | `L` |
| `listener/src/searcher/runtime/runtime-environment.ts` | 428 | `L/R/A` |

#### `crates/mev-core/src/telemetry/` — Wave R1->R4 (`w1-bin-telemetry / w4-telemetry-bin`, 14 files, 18,467 lines)

| Source File | Lines | Entry Reach |
|---|---:|---|
| `listener/src/searcher/backrun/victim-flight-recorder.ts` | 1200 | `L/R/A` |
| `listener/src/searcher/blockscan-trace-shadow-worker.ts` | 129 | `L/R/A` |
| `listener/src/searcher/blockscan-trace-shadow.ts` | 410 | `L/R/A` |
| `listener/src/searcher/canonical-header-journal.ts` | 350 | `L/R/A` |
| `listener/src/searcher/coalescing-async-writer.ts` | 107 | `-` |
| `listener/src/searcher/competitor-triage.ts` | 4039 | `R` |
| `listener/src/searcher/effective-mid-progress-file.ts` | 24 | `L/R/A` |
| `listener/src/searcher/events.ts` | 406 | `L/R/A` |
| `listener/src/searcher/live-fixture-recorder.ts` | 79 | `L` |
| `listener/src/searcher/live-run-gap-report.ts` | 4068 | `R` |
| `listener/src/searcher/live-run-victim-selector.ts` | 3199 | `R` |
| `listener/src/searcher/orderflow/observed-orderflow-journal.ts` | 2560 | `L/R/A` |
| `listener/src/searcher/orderflow/orderflow-evidence.ts` | 1553 | `R` |
| `listener/src/searcher/state-latency-diagnostics.ts` | 343 | `L/R/A` |

#### `crates/mev-core/src/pricing/` — Wave R2 (`w2-l0-pricing`, 51 files, 33,663 lines)

| Source File | Lines | Entry Reach |
|---|---:|---|
| `listener/src/searcher/blockscan-activity-mode.ts` | 29 | `L/R/A` |
| `listener/src/searcher/blockscan-activity-prefetch.ts` | 194 | `L/R/A` |
| `listener/src/searcher/blockscan-activity-transport.ts` | 318 | `L/R/A` |
| `listener/src/searcher/blockscan-effective-mid-history.ts` | 66 | `L/R/A` |
| `listener/src/searcher/blockscan-effective-mid.ts` | 3452 | `L/R/A` |
| `listener/src/searcher/blockscan-live-continuation.ts` | 1744 | `L/R/A` |
| `listener/src/searcher/blockscan-pricing-delta.ts` | 20 | `L/R/A` |
| `listener/src/searcher/blockscan-pricing-source-mode.ts` | 67 | `L/R/A` |
| `listener/src/searcher/blockscan-reorg-activity.ts` | 203 | `L/R/A` |
| `listener/src/searcher/blockscan-startup-cache.ts` | 73 | `L/R/A` |
| `listener/src/searcher/blockscan-startup-catchup.ts` | 211 | `L/R/A` |
| `listener/src/searcher/blockscan-startup-execution-preflight.ts` | 617 | `L/R/A` |
| `listener/src/searcher/blockscan-startup-filter.ts` | 50 | `L/R/A` |
| `listener/src/searcher/blockscan-startup-node-simulation.ts` | 706 | `L/R/A` |
| `listener/src/searcher/blockscan-state-cache.ts` | 213 | `L/R/A` |
| `listener/src/searcher/blockscan-state-coordinator.ts` | 5464 | `L/R/A` |
| `listener/src/searcher/blockscan-state-read-backend.ts` | 2989 | `L/R/A` |
| `listener/src/searcher/live-backends/revm-live-backend.ts` | 538 | `-` |
| `listener/src/searcher/live-backends/victim-overlay.ts` | 142 | `-` |
| `listener/src/searcher/live-conversion-physics.mjs` | 2398 | `L/R/A` |
| `listener/src/searcher/live-sql-pricing-admission.ts` | 562 | `L/R/A` |
| `listener/src/searcher/live-state-backend.ts` | 162 | `L` |
| `listener/src/searcher/node-strict-source-simulation.ts` | 24 | `L/R/A` |
| `listener/src/searcher/on-touch-funding-cache.ts` | 717 | `L/R/A` |
| `listener/src/searcher/pinned-reth-quote-backend.ts` | 2725 | `L/R/A` |
| `listener/src/searcher/pinned-warm-pools.ts` | 228 | `-` |
| `listener/src/searcher/pool-leg-refresh.ts` | 605 | `L/R/A` |
| `listener/src/searcher/revm-fault-diagnostics.ts` | 31 | `L/R/A` |
| `listener/src/searcher/revm-sim-client.ts` | 885 | `L/R/A` |
| `listener/src/searcher/revm-strict-simulation-transport.ts` | 577 | `L/R/A` |
| `listener/src/searcher/revm-strict-source-owner.ts` | 292 | `L/R/A` |
| `listener/src/searcher/revm-strict-source-simulation.ts` | 62 | `L/R/A` |
| `listener/src/searcher/simulator/credit-batch-probe.ts` | 490 | `L/R/A` |
| `listener/src/searcher/simulator/node-input-funding.ts` | 379 | `L/R/A` |
| `listener/src/searcher/simulator/node-program-quote.ts` | 179 | `L/R/A` |
| `listener/src/searcher/simulator/node-simulate-v1.ts` | 412 | `L/R/A` |
| `listener/src/searcher/simulator/node-strict-client.ts` | 850 | `L/R/A` |
| `listener/src/searcher/simulator/node-trace-simulation.ts` | 95 | `L/R/A` |
| `listener/src/searcher/simulator/prefix-replay.ts` | 82 | `L/R/A` |
| `listener/src/searcher/simulator/source-block.ts` | 330 | `L/R/A` |
| `listener/src/searcher/simulator/startup-prefix-batch-probe.ts` | 445 | `L/R/A` |
| `listener/src/searcher/simulator/startup-prefix-program.ts` | 227 | `L/R/A` |
| `listener/src/searcher/simulator/state-diff-override.ts` | 351 | `L/R/A` |
| `listener/src/searcher/sql-edge-price-index.ts` | 218 | `L/R/A` |
| `listener/src/searcher/sql-startup-price-input.ts` | 548 | `L/R/A` |
| `listener/src/searcher/sql-startup-price-sessions.ts` | 135 | `L/R/A` |
| `listener/src/shared/rpc/execution-error-classifier.ts` | 89 | `L/R/A` |
| `listener/src/shared/rpc/gzip-json-rpc-provider.ts` | 178 | `L/R/A` |
| `listener/src/shared/state/alchemy-rpc-meter.ts` | 204 | `L/R/A` |
| `listener/src/shared/state/ethereum-block-activity.ts` | 200 | `L/R/A` |
| `listener/src/shared/state/state-backend.ts` | 1887 | `L/R/A` |

#### `crates/mev-core/src/r2_overlay/` — Wave R2 (`w2-r2-overlay`, 33 files, 36,052 lines)

| Source File | Lines | Entry Reach |
|---|---:|---|
| `listener/src/searcher/backrun/types.ts` | 218 | `L/R/A` |
| `listener/src/searcher/backrun/victim-touch.ts` | 168 | `L/R/A` |
| `listener/src/searcher/blockscan-backrun-state-bridge.ts` | 278 | `L/R/A` |
| `listener/src/searcher/blockscan-eth-view.ts` | 942 | `L/R/A` |
| `listener/src/searcher/blockscan-ordered-pipeline.ts` | 189 | `L/R/A` |
| `listener/src/searcher/blockscan-pass-deadline.ts` | 63 | `L/R/A` |
| `listener/src/searcher/blockscan-pass-timeline.ts` | 158 | `L/R/A` |
| `listener/src/searcher/blockscan-pending-evidence.ts` | 162 | `L/R/A` |
| `listener/src/searcher/blockscan-pool-revert.ts` | 83 | `L/R/A` |
| `listener/src/searcher/blockscan-runtime-loop.ts` | 6101 | `L/R/A` |
| `listener/src/searcher/blockscan-seed-wave-barrier.ts` | 415 | `L/R/A` |
| `listener/src/searcher/blockscan-sim-reject-cache.ts` | 276 | `L/R/A` |
| `listener/src/searcher/blockscan-view-overrides.ts` | 51 | `-` |
| `listener/src/searcher/fast-keccak.ts` | 62 | `L/R/A` |
| `listener/src/searcher/latest-head-scheduler.ts` | 223 | `L/R/A` |
| `listener/src/searcher/live-reth-read-priority.ts` | 288 | `L/R/A` |
| `listener/src/searcher/reth-transport-scheduler.ts` | 445 | `L/R/A` |
| `listener/src/searcher/rpc-throttle-guard.ts` | 139 | `L/R/A` |
| `listener/src/searcher/runtime/backrun-victim-runtime.ts` | 3588 | `L/R/A` |
| `listener/src/searcher/runtime/live-blockscan-runtime.ts` | 6847 | `L/R/A` |
| `listener/src/searcher/simulator/direct-revert-hop.ts` | 131 | `L/R/A` |
| `listener/src/searcher/simulator/eth-simulate-v1.ts` | 7567 | `L/R/A` |
| `listener/src/searcher/simulator/r2-local.ts` | 4631 | `L/R/A` |
| `listener/src/searcher/simulator/revert-hop.ts` | 52 | `L/R/A` |
| `listener/src/searcher/simulator/state-stream-contracts.ts` | 470 | `L/R/A` |
| `listener/src/searcher/solver/balance-slots.ts` | 98 | `-` |
| `listener/src/searcher/solver/pool-state-cache.ts` | 1564 | `L/R/A` |
| `listener/src/searcher/solver/pool-state-updater.ts` | 464 | `-` |
| `listener/src/searcher/solver/post-impact-overrides.ts` | 176 | `-` |
| `listener/src/searcher/solver/victim-apply.ts` | 114 | `-` |
| `listener/src/searcher/transport-schedule-policy.ts` | 35 | `L/R/A` |
| `listener/src/searcher/venues/local-state-models/resources.ts` | 10 | `-` |
| `listener/src/searcher/venues/local-state-models/v3-state.ts` | 44 | `-` |

#### `crates/mev-streams/src/block_feed/` — Wave R2 (`w2-block-feeds`, 4 files, 1,452 lines)

| Source File | Lines | Entry Reach |
|---|---:|---|
| `listener/src/searcher/blockscan-head-feed.ts` | 377 | `L` |
| `listener/src/searcher/blockscan-observed-header.ts` | 225 | `L/R/A` |
| `listener/src/searcher/runtime/live-snapshot-client.ts` | 687 | `R` |
| `listener/src/searcher/runtime/replay-recovery-orchestrator.ts` | 163 | `R` |

#### `crates/mev-graph-enum/` — Wave R3 (`w3-graph-enum`, 31 files, 18,440 lines)

| Source File | Lines | Entry Reach |
|---|---:|---|
| `listener/src/searcher/amount-quote-continuity.ts` | 175 | `L/R/A` |
| `listener/src/searcher/backrun/backrun-overlay-graph.ts` | 5065 | `L/R/A` |
| `listener/src/searcher/blockscan-amount-reference.ts` | 780 | `L/R/A` |
| `listener/src/searcher/blockscan-enumeration-config.ts` | 46 | `L/R/A` |
| `listener/src/searcher/blockscan-enumeration-solver-telemetry.ts` | 1746 | `L/R/A` |
| `listener/src/searcher/blockscan-enumeration-solver-worker.ts` | 1546 | `-` |
| `listener/src/searcher/blockscan-profit-priority.ts` | 16 | `L/R/A` |
| `listener/src/searcher/blockscan-route-identity.ts` | 64 | `L/R/A` |
| `listener/src/searcher/detector/blockscan-candidate-refinement.ts` | 1041 | `L/R/A` |
| `listener/src/searcher/detector/blockscan-family-budget.ts` | 279 | `L/R/A` |
| `listener/src/searcher/detector/blockscan-hop-quotes.ts` | 620 | `L/R/A` |
| `listener/src/searcher/detector/blockscan-joint-dfs.ts` | 312 | `L/R/A` |
| `listener/src/searcher/detector/blockscan-mid-batch.ts` | 46 | `-` |
| `listener/src/searcher/detector/blockscan-nminus1-fallback.ts` | 291 | `L/R/A` |
| `listener/src/searcher/detector/blockscan-paired-dfs.ts` | 375 | `L/R/A` |
| `listener/src/searcher/detector/blockscan-paired-enumerator.ts` | 107 | `L/R/A` |
| `listener/src/searcher/detector/blockscan-scanner-core.ts` | 819 | `L/R/A` |
| `listener/src/searcher/detector/blockscan-scanner-production.ts` | 1687 | `L/R/A` |
| `listener/src/searcher/detector/blockscan-scanner.ts` | 79 | `-` |
| `listener/src/searcher/detector/blockscan-sizing-constants.ts` | 9 | `L/R/A` |
| `listener/src/searcher/detector/cycle-fingerprint.ts` | 23 | `L/R/A` |
| `listener/src/searcher/detector/detector.ts` | 309 | `L/R/A` |
| `listener/src/searcher/detector/lossless-2pool-core.ts` | 428 | `L/R/A` |
| `listener/src/searcher/detector/pool-impact.ts` | 1270 | `L/R/A` |
| `listener/src/searcher/detector/victim-effect.ts` | 265 | `L/R/A` |
| `listener/src/searcher/ev-evaluator.ts` | 468 | `L/R/A` |
| `listener/src/searcher/hot-path.ts` | 148 | `-` |
| `listener/src/searcher/profit-token-valuation.ts` | 71 | `L/R/A` |
| `listener/src/searcher/scanned-profit-token-valuation.ts` | 95 | `L/R/A` |
| `listener/src/searcher/strategy-taxonomy.ts` | 96 | `L/R/A` |
| `listener/src/searcher/strategy-views.ts` | 164 | `L/R/A` |

#### `crates/mev-botvm/` — Wave R3 (`w3-botvm`, 33 files, 12,490 lines)

| Source File | Lines | Entry Reach |
|---|---:|---|
| `listener/src/adapters/actual-amount-flow.ts` | 97 | `L/R/A` |
| `listener/src/adapters/adapter-descriptors.ts` | 32 | `L/R/A` |
| `listener/src/adapters/assert-balance.ts` | 26 | `L/R/A` |
| `listener/src/adapters/erc20.ts` | 92 | `L/R/A` |
| `listener/src/adapters/index.ts` | 9 | `L/R/A` |
| `listener/src/adapters/registry.ts` | 72 | `L/R/A` |
| `listener/src/adapters/runtime-amount-program.ts` | 664 | `L/R/A` |
| `listener/src/adapters/wrap.ts` | 67 | `L/R/A` |
| `listener/src/compiler.ts` | 86 | `L/R/A` |
| `listener/src/encoder.ts` | 298 | `L/R/A` |
| `listener/src/searcher/backrun/backrun-route-compiler.ts` | 3184 | `L/R/A` |
| `listener/src/searcher/claim/claim-exit-planner.ts` | 516 | `L/R/A` |
| `listener/src/searcher/effective-input-path-policy.ts` | 61 | `L/R/A` |
| `listener/src/searcher/execution/execution-leg-policy.ts` | 364 | `L/R/A` |
| `listener/src/searcher/execution/execution-leg-session.ts` | 175 | `L/R/A` |
| `listener/src/searcher/execution/production-leg-compiler.ts` | 844 | `L/R/A` |
| `listener/src/searcher/execution-asset-boundary.ts` | 266 | `L/R/A` |
| `listener/src/searcher/simulator/botvm-simulator.ts` | 123 | `L/R/A` |
| `listener/src/searcher/simulator/final-sim-lowering.ts` | 161 | `L/R/A` |
| `listener/src/searcher/simulator/runtime-program-match.ts` | 50 | `-` |
| `listener/src/searcher/simulator/runtime-settlement.ts` | 128 | `L/R/A` |
| `listener/src/shared/adapters/index.ts` | 2 | `L/R/A` |
| `listener/src/shared/compiler/compiler.ts` | 2 | `L/R/A` |
| `listener/src/shared/compiler/encoder.ts` | 2 | `L/R/A` |
| `listener/src/shared/constants/addresses.ts` | 76 | `L/R/A` |
| `listener/src/shared/executor/amount-rounding.ts` | 42 | `L/R/A` |
| `listener/src/shared/executor/botvm-execution-optimizer.ts` | 298 | `L/R/A` |
| `listener/src/shared/executor/botvm-executor.ts` | 370 | `L/R/A` |
| `listener/src/shared/executor/botvm-program-entry.ts` | 21 | `L/R/A` |
| `listener/src/shared/executor/botvm-static-lowering.ts` | 2423 | `L/R/A` |
| `listener/src/shared/executor/botvm-v4-dynamic-compiler.ts` | 1782 | `L/R/A` |
| `listener/src/shared/types/plan.ts` | 9 | `L/R/A` |
| `listener/src/types.ts` | 148 | `L/R/A` |

#### `crates/mev-core/src/accept/` — Wave R3 (`w3-accept-core`, 31 files, 25,700 lines)

| Source File | Lines | Entry Reach |
|---|---:|---|
| `listener/src/searcher/blind-production-artifacts.ts` | 432 | `L/R/A` |
| `listener/src/searcher/blind-production-audit.ts` | 481 | `L/R/A` |
| `listener/src/searcher/blind-production-compatibility.ts` | 284 | `L/R/A` |
| `listener/src/searcher/blind-production-runtime.ts` | 469 | `L/R/A` |
| `listener/src/searcher/blind-production-sanitize.ts` | 101 | `L/R/A` |
| `listener/src/searcher/blockscan-at-block-history.ts` | 232 | `L/R/A` |
| `listener/src/searcher/blockscan-final-simulation-method.ts` | 71 | `L/R/A` |
| `listener/src/searcher/blockscan-historical-benchmark.ts` | 126 | `L/R/A` |
| `listener/src/searcher/blockscan-live-stage-settings.ts` | 106 | `L/R/A` |
| `listener/src/searcher/blockscan-multicall.ts` | 9 | `L/R/A` |
| `listener/src/searcher/claim/claim-acceptance-gates.ts` | 2120 | `L/R/A` |
| `listener/src/searcher/claim/claim-rule4-causal-replay.ts` | 763 | `L/R/A` |
| `listener/src/searcher/exact-prefix-context.ts` | 25 | `L/R/A` |
| `listener/src/searcher/exact-prefix-plan.ts` | 57 | `L/R/A` |
| `listener/src/searcher/exact-trial-state.ts` | 161 | `L/R/A` |
| `listener/src/searcher/final-simulation-work-runtime.ts` | 1040 | `L/R/A` |
| `listener/src/searcher/production-runtime.ts` | 448 | `L/R/A` |
| `listener/src/searcher/protocol-acceptance-guard-core.mjs` | 1849 | `L/R/A` |
| `listener/src/searcher/protocol-acceptance-receipt.ts` | 44 | `L/R/A` |
| `listener/src/searcher/quoted-edge-exclusion-store.ts` | 415 | `A` |
| `listener/src/searcher/quoted-edge-funnel-gate.ts` | 3634 | `A` |
| `listener/src/searcher/rule4-causal-precision-replay.ts` | 2245 | `A` |
| `listener/src/searcher/runtime-evidence.ts` | 3 | `L/R/A` |
| `listener/src/searcher/simulator/acceptance-batch-rpc.ts` | 1341 | `L/R/A` |
| `listener/src/searcher/solver-execution-input-recorder.ts` | 108 | `L/R/A` |
| `listener/src/searcher/test/protocol-acceptance-cli.ts` | 328 | `A` |
| `listener/src/searcher/test/protocol-acceptance-test.ts` | 6699 | `A` |
| `listener/src/searcher/witness-replay/rule43-candidate-sampler.ts` | 413 | `L/R/A` |
| `listener/src/searcher/witness-replay/witness-replay-runner.ts` | 1186 | `L/R/A` |
| `listener/src/searcher/witness-replay/witness-selector.ts` | 119 | `L/R/A` |
| `listener/src/searcher/witness-replay/witness-source-store.ts` | 391 | `L/R/A` |

#### `crates/mev-core/src/{sizing,settlement}/` — Wave R4 (`w4-sizing-settle`, 28 files, 15,582 lines)

| Source File | Lines | Entry Reach |
|---|---:|---|
| `listener/src/searcher/backrun/victim-evaluator.ts` | 7256 | `L/R/A` |
| `listener/src/searcher/blockscan-solver-search-config.ts` | 127 | `L/R/A` |
| `listener/src/searcher/execution/backrun-targets.ts` | 92 | `L/R/A` |
| `listener/src/searcher/execution/disjoint-cycle-packer.ts` | 496 | `L/R/A` |
| `listener/src/searcher/execution/execution-core.ts` | 385 | `L/R/A` |
| `listener/src/searcher/execution/execution-settlement.ts` | 230 | `L/R/A` |
| `listener/src/searcher/execution/solver-search-session.ts` | 148 | `L/R/A` |
| `listener/src/searcher/simulator/blockscan-sim-amount-selector.ts` | 907 | `L/R/A` |
| `listener/src/searcher/simulator/sim-amount-search.ts` | 580 | `L/R/A` |
| `listener/src/searcher/simulator/sim-amount-selector.ts` | 130 | `L/R/A` |
| `listener/src/searcher/simulator/solver-batch-probe.ts` | 1443 | `L/R/A` |
| `listener/src/searcher/solver/amount-bounds.ts` | 88 | `L/R/A` |
| `listener/src/searcher/solver/amount-propagation.ts` | 202 | `L/R/A` |
| `listener/src/searcher/solver/amount-rejection.ts` | 8 | `L/R/A` |
| `listener/src/searcher/solver/curve-math.ts` | 197 | `L/R/A` |
| `listener/src/searcher/solver/final-verify-gate.ts` | 23 | `L/R/A` |
| `listener/src/searcher/solver/flash-liquidity.ts` | 130 | `L/R/A` |
| `listener/src/searcher/solver/plan-builder.ts` | 151 | `L/R/A` |
| `listener/src/searcher/solver/plan-fragment-requirements.ts` | 41 | `L/R/A` |
| `listener/src/searcher/solver/quoter.ts` | 74 | `L/R/A` |
| `listener/src/searcher/solver/sequential-quote-error.ts` | 5 | `L/R/A` |
| `listener/src/searcher/solver/solver.ts` | 1162 | `L/R/A` |
| `listener/src/searcher/solver/v2-constant-product-math.ts` | 14 | `L/R/A` |
| `listener/src/searcher/solver/v2-fee.ts` | 16 | `L/R/A` |
| `listener/src/searcher/solver/v3-math.ts` | 406 | `L/R/A` |
| `listener/src/searcher/solver/v4-math.ts` | 345 | `-` |
| `listener/src/shared/coinbase-bribe.ts` | 892 | `L/R/A` |
| `listener/src/shared/profit-mode.ts` | 34 | `L/R/A` |

#### `crates/mev-streams/src/orderflow/` — Wave R4 (`w4-orderflow`, 17 files, 14,258 lines)

| Source File | Lines | Entry Reach |
|---|---:|---|
| `listener/src/searcher/backrun/historical-victim-rpc.ts` | 96 | `R` |
| `listener/src/searcher/backrun/state-stream-historical-replay.ts` | 2630 | `L/R/A` |
| `listener/src/searcher/orderflow/builder-state-stream-source.ts` | 123 | `L/R/A` |
| `listener/src/searcher/orderflow/kyberswap-dslo-source.ts` | 175 | `L` |
| `listener/src/searcher/orderflow/kyberswap-dslo.ts` | 126 | `L` |
| `listener/src/searcher/orderflow/manual-source.ts` | 150 | `L/R/A` |
| `listener/src/searcher/orderflow/mev-blocker-source.ts` | 569 | `L/R/A` |
| `listener/src/searcher/orderflow/mev-share-source.ts` | 920 | `L/R` |
| `listener/src/searcher/orderflow/orderflow-observer.ts` | 113 | `L/R/A` |
| `listener/src/searcher/orderflow/public-mempool-source.ts` | 1849 | `L/R` |
| `listener/src/searcher/orderflow/servo-source.ts` | 833 | `L/R/A` |
| `listener/src/searcher/orderflow/ws-handshake-timeout.ts` | 21 | `L/R/A` |
| `listener/src/searcher/runtime/builder-state-stream-trigger.ts` | 2953 | `L/R/A` |
| `listener/src/searcher/runtime/mev-blocker-backrun-trigger.ts` | 590 | `L/R/A` |
| `listener/src/searcher/runtime/orderflow-listener-lifecycle.ts` | 498 | `L/R/A` |
| `listener/src/searcher/runtime/public-mempool-backrun-trigger.ts` | 2257 | `L` |
| `listener/src/searcher/runtime/public-quote-stream.ts` | 355 | `L` |

#### `crates/mev-submitter/` — Wave R4 (`w4-submitter-safety`, 18 files, 9,111 lines)

| Source File | Lines | Entry Reach |
|---|---:|---|
| `listener/src/searcher/execution/builder-bundle-channel.ts` | 3406 | `L/R/A` |
| `listener/src/searcher/execution/bundle-router.ts` | 349 | `L/R/A` |
| `listener/src/searcher/execution/inclusion-tracker.ts` | 119 | `L/R/A` |
| `listener/src/searcher/execution/mev-blocker-channel.ts` | 785 | `L/R/A` |
| `listener/src/searcher/execution/mev-share-channel.ts` | 813 | `L/R/A` |
| `listener/src/searcher/execution/servo-channel.ts` | 675 | `L/R/A` |
| `listener/src/searcher/execution/submission-coordinator.ts` | 78 | `L/R/A` |
| `listener/src/searcher/execution/submission-preference.ts` | 53 | `L/R/A` |
| `listener/src/searcher/live-envelope.ts` | 94 | `L/R/A` |
| `listener/src/searcher/live-signer.ts` | 23 | `L/R/A` |
| `listener/src/searcher/standing-guard.ts` | 48 | `L/R/A` |
| `listener/src/shared/bounded-live-session.ts` | 191 | `L/R/A` |
| `listener/src/shared/builder-observations.ts` | 367 | `L/R/A` |
| `listener/src/shared/fast-native-signer.ts` | 450 | `L/R/A` |
| `listener/src/shared/pinned-wallet-balance.ts` | 43 | `L/R/A` |
| `listener/src/shared/submission-fees.ts` | 562 | `L/R/A` |
| `listener/src/shared/submission-followup.ts` | 102 | `L` |
| `listener/src/submitter.ts` | 953 | `L/R/A` |

#### `retired-napi-bridge` — Wave R5 (`integrator-2`, 4 files, 8,061 lines)

| Source File | Lines | Entry Reach |
|---|---:|---|
| `listener/src/searcher/detector/blockscan-paired-rust.ts` | 797 | `L/R/A` |
| `listener/src/searcher/detector/blockscan-rust-artifact.ts` | 56 | `L/R/A` |
| `listener/src/searcher/simulator/hot-wire-codec.ts` | 3596 | `L/R/A` |
| `listener/src/searcher/simulator/rust-revm-state-bridge.ts` | 3612 | `L/R/A` |

#### `offline-discovery-tooling` — Offline / Keep-TS (`offline-boundary`, 68 files, 41,331 lines)

| Source File | Lines | Entry Reach |
|---|---:|---|
| `listener/src/searcher/all-selector-parquet-census.ts` | 451 | `L/R/A` |
| `listener/src/searcher/analyze-address-live-coverage.ts` | 2086 | `R` |
| `listener/src/searcher/analyze-live-enumeration-noise.ts` | 888 | `-` |
| `listener/src/searcher/analyze-selector-funnel.ts` | 821 | `-` |
| `listener/src/searcher/auto-close-route-gap.ts` | 283 | `-` |
| `listener/src/searcher/blockscan-at-block-cli.ts` | 1102 | `-` |
| `listener/src/searcher/blockscan-bigquery-activity.ts` | 244 | `-` |
| `listener/src/searcher/blockscan-import-live-baseline-cli.ts` | 128 | `-` |
| `listener/src/searcher/blockscan-import-live-baseline.ts` | 87 | `-` |
| `listener/src/searcher/blockscan-startup-table-cli.ts` | 218 | `-` |
| `listener/src/searcher/build-declarative-production.ts` | 325 | `-` |
| `listener/src/searcher/build-family-capability-manifest.ts` | 1414 | `-` |
| `listener/src/searcher/build-ready-rule-bindings.ts` | 70 | `-` |
| `listener/src/searcher/build-selector-execution-source.ts` | 1342 | `A` |
| `listener/src/searcher/check-selector-sources.ts` | 8 | `-` |
| `listener/src/searcher/colab-a100-runner.ts` | 2386 | `L/R/A` |
| `listener/src/searcher/colab-warm-pool.ts` | 1329 | `L/R/A` |
| `listener/src/searcher/default-authority-cutover-gate.ts` | 55 | `-` |
| `listener/src/searcher/dex-discovery-transport.ts` | 258 | `-` |
| `listener/src/searcher/discover-indirect-callers.ts` | 408 | `-` |
| `listener/src/searcher/discover-routers.ts` | 382 | `-` |
| `listener/src/searcher/discovery-backfill-lane.ts` | 1002 | `-` |
| `listener/src/searcher/discovery-dex-cursor.ts` | 95 | `-` |
| `listener/src/searcher/discovery-source-watermark.ts` | 329 | `-` |
| `listener/src/searcher/fixtures/default-token-graph.ts` | 140 | `-` |
| `listener/src/searcher/fixtures/victims.ts` | 43 | `-` |
| `listener/src/searcher/historical-resource-cleanup.ts` | 14 | `-` |
| `listener/src/searcher/live-conversion-physics.d.mts` | 211 | `-` |
| `listener/src/searcher/migration-cleanup-receipt.ts` | 476 | `-` |
| `listener/src/searcher/node-paired-live-distill-dry-run.ts` | 101 | `-` |
| `listener/src/searcher/node-serial-systemic-live.ts` | 75 | `-` |
| `listener/src/searcher/parquet-dql-cli.ts` | 347 | `L/R/A` |
| `listener/src/searcher/parquet-trace-engine.ts` | 2478 | `L/R/A` |
| `listener/src/searcher/parquet-trace-worker.d.mts` | 41 | `-` |
| `listener/src/searcher/parquet-trace-worker.mjs` | 1964 | `L/R/A` |
| `listener/src/searcher/physical-non-conversion-core.d.mts` | 1 | `-` |
| `listener/src/searcher/pool-discovery-read-backend.ts` | 103 | `-` |
| `listener/src/searcher/production-startup-package.d.mts` | 610 | `-` |
| `listener/src/searcher/protocol-acceptance-guard-core.d.mts` | 390 | `-` |
| `listener/src/searcher/protocol-discovery-erc20-state.ts` | 220 | `-` |
| `listener/src/searcher/ready-activity-archive.ts` | 650 | `-` |
| `listener/src/searcher/ready-family-activation-cli.ts` | 56 | `-` |
| `listener/src/searcher/ready-family-update-cli.ts` | 378 | `-` |
| `listener/src/searcher/ready-rule-migration-cli.ts` | 122 | `-` |
| `listener/src/searcher/rebuild-read-provider.ts` | 424 | `-` |
| `listener/src/searcher/recent-call-seed-scan.ts` | 154 | `-` |
| `listener/src/searcher/route-gap-watcher.ts` | 538 | `-` |
| `listener/src/searcher/s1-cutover-readiness.ts` | 69 | `-` |
| `listener/src/searcher/selector-discovery-parity-gate.ts` | 666 | `R` |
| `listener/src/searcher/selector-parity-physical-exclusion.ts` | 273 | `L/R/A` |
| `listener/src/searcher/serial-systemic-live-evidence.ts` | 144 | `-` |
| `listener/src/searcher/source-code-cache.ts` | 102 | `-` |
| `listener/src/searcher/sql-incremental-merge.ts` | 457 | `L/R/A` |
| `listener/src/searcher/sql-incremental-window-cli.ts` | 1980 | `L/R/A` |
| `listener/src/searcher/sql-live-input-cli.ts` | 56 | `L/R/A` |
| `listener/src/searcher/startup-universe-rebuild.ts` | 52 | `-` |
| `listener/src/searcher/systemic-live-gate.ts` | 120 | `-` |
| `listener/src/searcher/templates/family-plugin/skeleton.ts` | 46 | `-` |
| `listener/src/searcher/unadapted-activity-radar.ts` | 770 | `L/R/A` |
| `listener/src/searcher/universe-rebuild-checkpoint.ts` | 3272 | `L/R/A` |
| `listener/src/searcher/universe-rebuild-probe-cli.ts` | 217 | `-` |
| `listener/src/searcher/universe-rebuild-production.ts` | 4612 | `-` |
| `listener/src/searcher/universe-rebuild-runner.ts` | 2141 | `L/R/A` |
| `listener/src/searcher/universe-rebuild-startup-cli.ts` | 143 | `-` |
| `listener/src/searcher/universe-rebuild-status-cli.ts` | 127 | `-` |
| `listener/src/searcher/universe-rebuild-status-snapshot.ts` | 51 | `-` |
| `listener/src/searcher/venues/capability-content-hash.ts` | 675 | `L/R/A` |
| `listener/src/searcher/venues/declarative-module-dependencies.ts` | 111 | `L/R/A` |
