//! Complete `clap` CLI definition for the synchronized 3-entrypoint `mev-searcher` binary
//! (`live | replay | accept`), covering every flag catalogued in `rust/obligations-source.toml`.

#![forbid(unsafe_code)]

use std::path::PathBuf;

use clap::{Args, Parser, Subcommand, ValueEnum};
use mev_contracts::ReplayTimingMode;

#[derive(Debug, Parser)]
#[command(
    name = "mev-searcher",
    version,
    about = "Pure-Rust MEV Searcher (Live-First 3-Entrypoint Single Binary: live | replay | accept)"
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Command,
}

#[derive(Debug, Subcommand)]
pub enum Command {
    /// Live real-time searcher (Beacon SSE + Reth newHeads + 6 orderflow streams + 4-channel WaveSink)
    Live(Box<LiveArgs>),
    /// Offline 0-CU deterministic / wall-1x preemptive replay against frozen Stage 0 corpora
    Replay(Box<ReplayArgs>),
    /// Offline 0-CU 177-family protocol acceptance harness (full 95k+ quoted edges)
    Accept(Box<AcceptArgs>),
}

/// Shared Ready / release / RPC / executor / diagnostic arguments common across `live | replay | accept`.
#[derive(Debug, Clone, Args)]
pub struct CommonBootstrapArgs {
    /// Authorized run output directory owning the 8 Stage 6.5.4 artifact families
    #[arg(long)]
    pub run_dir: Option<PathBuf>,
    /// Ethereum chain ID (mainnet = 1)
    #[arg(long)]
    pub chain_id: Option<u64>,
    /// Explicit HTTP/HTTPS JSON-RPC URL
    #[arg(long)]
    pub rpc_url: Option<String>,
    /// JSON file containing RPC endpoint URL (`MAINNET_RPC_URL` / `rpcUrl` / `url`)
    #[arg(long)]
    pub rpc_file: Option<PathBuf>,
    /// Sealed Ready topology directory (e.g. Stage 0 `package-a-sealed-acceptance`)
    #[arg(long)]
    pub ready_dir: Option<PathBuf>,
    /// Sealed release package directory (`release.json`, `profile.json`, `runtime-input/`, `acceptance/`)
    #[arg(long)]
    pub release_dir: Option<PathBuf>,
    /// External fail-closed SHA-256 identity lock for `<release_dir>/release.json`
    /// (`MEV_EXPECTED_RELEASE_SHA256`, required by default in sealed mode, `live`, and
    /// `accept --enforce-active`)
    #[arg(long)]
    pub expected_release_sha256: Option<String>,
    /// Explicit local/dev diagnostic opt-in allowing unpinned sealed release loading without
    /// `--expected-release-sha256` / `MEV_EXPECTED_RELEASE_SHA256` (default: false; FORBIDDEN
    /// in `live`, `accept --enforce-active`, and `replay --replay-mode=production`)
    #[arg(long, default_value_t = false)]
    pub allow_unpinned_release: bool,
    /// Protocol acceptance root directory
    #[arg(long)]
    pub acceptance_root: Option<PathBuf>,
    /// Declarative selector-native venues root directory
    #[arg(long)]
    pub venues_root: Option<PathBuf>,
    /// Deployed BotVM executor address (`0x...`)
    #[arg(long)]
    pub botvm_address: Option<String>,
    /// Deployed BotVM owner address (`0x...`)
    #[arg(long)]
    pub botvm_owner: Option<String>,
    /// Dry-run BotVM bytecode override switch (`0` or `1`)
    #[arg(long)]
    pub botvm_code_override: Option<String>,
    /// Executor address alias (`--executor`)
    #[arg(long)]
    pub executor: Option<String>,
    /// Signer / owner wallet address alias (`--wallet`)
    #[arg(long)]
    pub wallet: Option<String>,
    /// Profit mode (`positive-ev` | `max-profit`)
    #[arg(long)]
    pub profit_mode: Option<String>,
    /// Maximum hop depth for enumeration (`2..=6`)
    #[arg(long)]
    pub max_hops: Option<u32>,
    /// Effective WETH quote input amount (e.g. `0.02`)
    #[arg(long)]
    pub weth_input: Option<String>,
    /// Emit structured JSON summary to stdout
    #[arg(long, default_value_t = false)]
    pub json: bool,
    /// Stage 1 Ready + Telemetry smoke verification: boots Ready package, emits `live.log` +
    /// `state-stream-frames.jsonl` + `index.sqlite`, runs 5-step shutdown, and exits cleanly.
    #[arg(long, default_value_t = false)]
    pub verify_ready_only: bool,
    /// Optional bounded wait (ms) before natural exit so OS `SIGTERM` graceful drain can be tested cleanly.
    #[arg(long)]
    pub hold_for_signal_ms: Option<u64>,
}

#[derive(Debug, Clone, Args)]
pub struct LiveArgs {
    #[command(flatten)]
    pub common: CommonBootstrapArgs,
    /// Explicitly run in dry-run mode (real `fast_sign` signing, zero network broadcast)
    #[arg(long, default_value_t = false)]
    pub dry_run: bool,
    /// Explicitly request Stage-6.5-gated live broadcast (strictly requires bounded live session,
    /// non-placeholder coinbase tipper, safety limits, `--expected-release-sha256`, and
    /// `--confirm-stage65-broadcast` / `SEARCHER_LIVE_BROADCAST_ARMED=1`)
    #[arg(long, default_value_t = false)]
    pub broadcast: bool,
    /// Explicit Stage 6.5 live broadcast arming confirmation (`SEARCHER_LIVE_BROADCAST_ARMED=1`)
    #[arg(long, default_value_t = false)]
    pub confirm_stage65_broadcast: bool,
    /// Beacon SSE head feed URL (`http://` or `https://`)
    #[arg(long)]
    pub beacon_sse_url: Option<String>,
    /// Local Reth WebSocket URL (`ws://` or `wss://`)
    #[arg(long)]
    pub reth_ws_url: Option<String>,
    /// Local Reth MDBX database path for 0-CU cold L0 pricing (`SEARCHER_RETH_MDBX_PATH`)
    #[arg(long)]
    pub mdbx_path: Option<PathBuf>,
    /// Clean cold start L0 fresh-prices over local MDBX (0 CU; default true for `live`)
    #[arg(long, default_value_t = false)]
    pub fresh_prices: bool,
    /// Opt out of cold L0 fresh-prices startup (uses continuation / shared state instead)
    #[arg(long, default_value_t = false)]
    pub no_fresh_prices: bool,
    /// Comma-separated enabled orderflow streams (`state-stream,mempool,mev-blocker,servo,mev-share,claim`)
    #[arg(long)]
    pub streams: Option<String>,
    /// Comma-separated enabled submission channels (`builder-bundle,mev-share,mev-blocker,servo`)
    #[arg(long)]
    pub channels: Option<String>,
    /// Path to armed Stage 6.5 bounded live session JSON marker (`SEARCHER_LIVE_SESSION_PATH`)
    #[arg(long)]
    pub bounded_live_session: Option<PathBuf>,
    /// Deployed coinbase tipper contract address (`SEARCHER_COINBASE_TIPPER_ADDRESS`)
    #[arg(long)]
    pub coinbase_tipper: Option<String>,
    /// Maximum single transaction spend ceiling in ETH (`MEV_LIVE_MAX_WALLET_ETH`)
    #[arg(long)]
    pub max_single_tx_eth: Option<String>,
    /// Minimum owner ETH balance floor in ETH (`SEARCHER_MIN_OWNER_ETH`)
    #[arg(long)]
    pub min_owner_eth: Option<String>,
    /// Maximum gas price cap in Gwei (`SEARCHER_MAX_GAS_GWEI`)
    #[arg(long)]
    pub max_gas_gwei: Option<u64>,
    /// Minimum net profit threshold in wei (`SEARCHER_BACKRUN_MIN_NET_WEI`)
    #[arg(long)]
    pub min_net_profit_wei: Option<String>,
    /// BlockScan pricing source mode (`fresh-prices` | `shared-live-journal` | `live-continuation`)
    #[arg(long)]
    pub blockscan_pricing_source: Option<String>,
    /// Explicit `orderflow-journal/` output directory
    #[arg(long)]
    pub orderflow_journal_dir: Option<PathBuf>,
    /// Explicit shadow JSONL output path
    #[arg(long)]
    pub shadow_log: Option<PathBuf>,
    /// Shared live state directory
    #[arg(long)]
    pub shared_live_state_dir: Option<PathBuf>,
    /// Disable shared live state reuse
    #[arg(long, default_value_t = false)]
    pub no_shared_live_state: bool,
    /// Ready pool directory
    #[arg(long)]
    pub ready_pool_dir: Option<PathBuf>,
    /// Ready window size in blocks
    #[arg(long)]
    pub ready_window_blocks: Option<u64>,
    /// Disable automatic Ready rebuild
    #[arg(long, default_value_t = false)]
    pub no_auto_build_ready: bool,
    /// Allow stale Ready package without failing startup
    #[arg(long, default_value_t = false)]
    pub allow_stale_ready: bool,
    /// Comma-separated selector hexes to disable
    #[arg(long)]
    pub disable_selectors: Option<String>,
    /// Comma-separated selector hexes to force-refresh
    #[arg(long)]
    pub refresh_selectors: Option<String>,
    /// Record a self-contained persistent tape directory (`state-snapshot.sqlite`,
    /// `state-stream-frames*.jsonl`, `orderflow-journal/`, `live.log`, `manifest.json`)
    #[arg(long)]
    pub record_tape_dir: Option<PathBuf>,
    /// Deterministic stop cap on committed blocks (runs orderly 5-step shutdown after N blocks)
    #[arg(long)]
    pub max_blocks: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum CliReplayDiscipline {
    #[value(name = "deterministic-parity")]
    DeterministicParity,
    #[value(name = "live-equivalent")]
    LiveEquivalent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum CliReplayMode {
    Sequential,
    #[value(name = "wall-1x")]
    Wall1x,
    #[value(name = "event-overlap")]
    EventOverlap,
}

impl From<CliReplayMode> for ReplayTimingMode {
    fn from(value: CliReplayMode) -> Self {
        match value {
            CliReplayMode::Sequential => ReplayTimingMode::Sequential,
            CliReplayMode::Wall1x => ReplayTimingMode::Wall1x,
            CliReplayMode::EventOverlap => ReplayTimingMode::EventOverlap,
        }
    }
}

#[derive(Debug, Clone, Args)]
pub struct ReplayArgs {
    #[command(flatten)]
    pub common: CommonBootstrapArgs,
    /// Replay timing discipline (`sequential`, `wall-1x`, or `event-overlap`)
    #[arg(long, value_enum)]
    pub mode: Option<CliReplayMode>,
    /// Standardized persistent tape directory (honors `MEV_TEST_TAPE_DIR`, defaulting to
    /// `/opt/mev-cloud/golden-stage0/tapes/latest` when invoked without explicit sub-paths)
    #[arg(long)]
    pub tape_dir: Option<PathBuf>,
    /// Replay execution discipline (`deterministic-parity` | `live-equivalent`)
    #[arg(long, value_enum)]
    pub replay_discipline: Option<CliReplayDiscipline>,
    /// Alias matching TS `--state-stream-timing` (`sequential`, `wall-1x`, or `event-overlap`)
    #[arg(long)]
    pub state_stream_timing: Option<String>,
    /// Optional Stage 0 corpus directory (e.g. `package-b-dryrun`)
    #[arg(long)]
    pub corpus_dir: Option<PathBuf>,
    /// Directory containing recorded `state-stream-frames*.jsonl` segments for offline replay
    #[arg(long)]
    pub replay_frames_dir: Option<PathBuf>,
    /// Offline Stage 0 `package-b-state-fixture` directory (0 Alchemy CU replay state fixture)
    #[arg(long)]
    pub package_b_state_fixture: Option<PathBuf>,
    /// Local Reth MDBX database path for historical replay against local Reth (`SEARCHER_RETH_MDBX_PATH` / `RETH_MDBX_PATH`)
    #[arg(long)]
    pub mdbx_path: Option<PathBuf>,
    /// Seed L0 prices / continuation state from existing `price-continuation` directory
    #[arg(long)]
    pub seed_continuation_dir: Option<PathBuf>,
    /// Emit `gap-report-v2.json` alongside the 8 owned artifacts + `run-artifacts-manifest.json`
    #[arg(long, default_value_t = false)]
    pub emit_gap_report: bool,
    /// Emit `wide-cap-2000-recall.json` alongside replay artifacts
    #[arg(long, default_value_t = false)]
    pub emit_wide_cap_recall: bool,
    /// Run the offline 5-frame Stage 7A real-tool contract smoke harness into `--run-dir`
    #[arg(long, default_value_t = false)]
    pub stage7a_smoke: bool,
    /// Replay execution discipline (`production` | `adapter` | `diagnostic` | `benchmark`)
    #[arg(long)]
    pub replay_mode: Option<String>,
    /// Runtime code source mode (`workspace` | `release`)
    #[arg(long)]
    pub runtime_source: Option<String>,
    /// Output directory alias (`--out-dir`)
    #[arg(long)]
    pub out_dir: Option<PathBuf>,
    /// Single target block to replay
    #[arg(long)]
    pub target_block: Option<u64>,
    /// Replay through block height
    #[arg(long)]
    pub through_block: Option<u64>,
    /// Replay window start block
    #[arg(long)]
    pub from_block: Option<u64>,
    /// Replay window end block
    #[arg(long)]
    pub to_block: Option<u64>,
    /// Enforce strict block cutoff
    #[arg(long, default_value_t = false)]
    pub strict_cutoff: bool,
    /// Prefix replay through transaction index
    #[arg(long)]
    pub prefix_through_index: Option<u32>,
    /// Comma-separated ascending transaction indices for prefix replay
    #[arg(long)]
    pub prefix_tx_indices: Option<String>,
    /// Victim transaction hash for backrun replay
    #[arg(long)]
    pub backrun_victim_tx: Option<String>,
    /// Backrun channel override
    #[arg(long)]
    pub backrun_channel: Option<String>,
    /// Backrun evaluation budget in ms (diagnostic override)
    #[arg(long)]
    pub backrun_eval_budget_ms: Option<u64>,
    /// Ignore block prefix transactions during backrun replay (diagnostic override)
    #[arg(long, default_value_t = false)]
    pub backrun_ignore_block_prefix: bool,
    /// Replay observed victims from orderflow journal
    #[arg(long, default_value_t = false)]
    pub replay_observed_victims: bool,
    /// Warm state only without executing replays
    #[arg(long, default_value_t = false)]
    pub warm_only: bool,
    /// Disable shared live state reuse
    #[arg(long, default_value_t = false)]
    pub no_shared_live_state: bool,
    /// Shared live state directory
    #[arg(long)]
    pub shared_live_state_dir: Option<PathBuf>,
    /// Seed state directory
    #[arg(long)]
    pub seed_state_dir: Option<PathBuf>,
    /// Comma-separated selector hexes to refresh (diagnostic override)
    #[arg(long)]
    pub refresh_selectors: Option<String>,
    /// Comma-separated selector hexes to disable (diagnostic override)
    #[arg(long)]
    pub disable_selectors: Option<String>,
    /// Block window JSON file
    #[arg(long)]
    pub window_file: Option<PathBuf>,
    /// State-stream replay file path
    #[arg(long)]
    pub state_stream_replay_file: Option<PathBuf>,
    /// State-stream frames JSONL file path
    #[arg(long)]
    pub state_stream_frames_file: Option<PathBuf>,
    /// MEV-Share frames JSONL file path
    #[arg(long)]
    pub mev_share_frames_file: Option<PathBuf>,
    /// Disable state-stream replay
    #[arg(long, default_value_t = false)]
    pub no_state_stream_replay: bool,
    /// Specific transaction hash(es) to replay (repeatable)
    #[arg(long)]
    pub tx: Vec<String>,
    /// File containing transaction hashes to replay
    #[arg(long)]
    pub tx_file: Option<PathBuf>,
    /// Target contract/pool address filter
    #[arg(long)]
    pub address: Option<String>,
    /// Shadow log file path
    #[arg(long)]
    pub shadow_log: Option<PathBuf>,
    /// Live run identifier or directory path (`--live-run`)
    #[arg(long)]
    pub live_run: Option<String>,
    /// Victim selection mode (`--victim-mode`)
    #[arg(long)]
    pub victim_mode: Option<String>,
    /// Root directory containing live runs
    #[arg(long)]
    pub live_runs_root: Option<PathBuf>,
    /// Orderflow journal directory
    #[arg(long)]
    pub orderflow_journal_dir: Option<PathBuf>,
    /// Orderflow window binary path
    #[arg(long)]
    pub orderflow_window: Option<PathBuf>,
    /// Expected run ID lock for fail-closed verification
    #[arg(long)]
    pub expected_run_id: Option<String>,
    /// Include filtered drops during orderflow analysis
    #[arg(long, default_value_t = false)]
    pub include_filtered_drops: bool,
    /// Limit number of processed items
    #[arg(long)]
    pub limit: Option<u64>,
    /// Address-to-block mapping anchor
    #[arg(long)]
    pub address_to_block: Option<u64>,
    /// Skip replay execution
    #[arg(long, default_value_t = false)]
    pub no_replay: bool,
    /// Analyze recorded artifacts only
    #[arg(long, default_value_t = false)]
    pub analyze_only: bool,
    /// Run competitor triage only
    #[arg(long, default_value_t = false)]
    pub triage_only: bool,
    /// Generate `gap-report-v2.json`
    #[arg(long, default_value_t = false)]
    pub gap_report: bool,
    /// Filter by strategy kind (`BLOCKSCAN` | `BACKRUN` | `EXCLUDED`)
    #[arg(long)]
    pub strategy_kind: Option<String>,
    /// Filter by backrun source (`public-mempool` | `mev-blocker` | `servo` | `mev-share` | `state-stream`)
    #[arg(long)]
    pub backrun_source: Option<String>,
    /// Compare against prior run directory/report
    #[arg(long)]
    pub compare_run: Option<PathBuf>,
    /// Export regression fixture to path
    #[arg(long)]
    pub export_regression_fixture: Option<PathBuf>,
    /// Maximum blocks to scan/replay
    #[arg(long)]
    pub max_blocks: Option<u64>,
    /// Ready pool directory
    #[arg(long)]
    pub ready_pool_dir: Option<PathBuf>,
    /// Ready window size in blocks
    #[arg(long)]
    pub ready_window_blocks: Option<u64>,
    /// Disable automatic Ready build
    #[arg(long, default_value_t = false)]
    pub no_auto_build_ready: bool,
    /// Allow stale Ready package
    #[arg(long, default_value_t = false)]
    pub allow_stale_ready: bool,
    /// Maximum number of replays to execute
    #[arg(long)]
    pub max_replays: Option<u64>,
}

#[derive(Debug, Clone, Args)]
pub struct AcceptArgs {
    #[command(flatten)]
    pub common: CommonBootstrapArgs,
    /// Anchor block number for 177-family acceptance verification
    #[arg(long)]
    pub anchor_block: Option<u64>,
    /// Current head block height alias (`--head`)
    #[arg(long)]
    pub head: Option<u64>,
    /// Filter displayed selector family rows (`--selector 0x...`, repeatable)
    #[arg(long)]
    pub selector: Vec<String>,
    /// Force rebuild of 7200-block isolated dual tables
    #[arg(long, default_value_t = false)]
    pub refresh_tables: bool,
    /// Seed isolated tables/edges from existing export directory
    #[arg(long)]
    pub seed_export_dir: Option<PathBuf>,
    /// Seed isolated tables/prices from existing continuation directory
    #[arg(long)]
    pub seed_continuation_dir: Option<PathBuf>,
    /// Offline Stage 0 `package-b-state-fixture` directory (0 Alchemy CU Rule 2/3 witness replay)
    #[arg(long)]
    pub package_b_state_fixture: Option<PathBuf>,
    /// Offline Stage 0 `recent-100b-logs-fixture` directory (0 Alchemy CU Rule 4 100-block touch replay)
    #[arg(long)]
    pub recent_100b_logs_fixture: Option<PathBuf>,
    /// Parquet store root directory
    #[arg(long)]
    pub parquet_store: Option<PathBuf>,
    /// Exit code 1 if any enabled:true family fails
    #[arg(long, default_value_t = false)]
    pub enforce_active: bool,
}
