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
    /// Offline 0-CU deterministic / wall-1x preemptive replay against recorded `input-journal.zst`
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
    /// Deterministic stop cap on committed blocks (runs orderly 5-step shutdown after N blocks)
    #[arg(long)]
    pub max_blocks: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum CliReplayMode {
    #[value(name = "deterministic", alias = "sequential")]
    Deterministic,
    #[value(name = "wall-1x")]
    Wall1x,
}

impl From<CliReplayMode> for ReplayTimingMode {
    fn from(value: CliReplayMode) -> Self {
        match value {
            CliReplayMode::Deterministic => ReplayTimingMode::Sequential,
            CliReplayMode::Wall1x => ReplayTimingMode::Wall1x,
        }
    }
}

/// Strictly wired replay CLI surface (Cut 1: zero legacy tape/sqlite/frames/orderflow flags,
/// zero unwired overrides — unknown flags fail fast via clap!).
#[derive(Debug, Clone, Args)]
pub struct ReplayArgs {
    /// Path to recorded `input-journal.zst` (or run directory containing `input-journal.zst`)
    #[arg(long)]
    pub input_journal: Option<PathBuf>,
    /// Sealed release package directory (`--release` / `--release-dir` / `--ready-dir`)
    #[arg(long = "release", visible_alias = "release-dir", visible_alias = "ready-dir")]
    pub release: Option<PathBuf>,
    /// Replay timing & execution mode (`deterministic` [alias: `sequential`] or `wall-1x`)
    #[arg(long, value_enum)]
    pub mode: Option<CliReplayMode>,
    /// Output directory for replay logs & artifacts (`--out-dir` / `--run-dir`)
    #[arg(long = "out-dir", visible_alias = "run-dir")]
    pub out_dir: Option<PathBuf>,
    /// External fail-closed SHA-256 identity lock for `<release>/release.json`
    #[arg(long)]
    pub expected_release_sha256: Option<String>,
    /// Explicit local/dev opt-in allowing unpinned sealed release loading without
    /// `--expected-release-sha256` / `MEV_EXPECTED_RELEASE_SHA256`
    #[arg(long, default_value_t = false)]
    pub allow_unpinned_release: bool,
    /// Declarative selector-native venues root directory
    #[arg(long)]
    pub venues_root: Option<PathBuf>,
    /// Local loopback Reth JSON-RPC URL (`http://127.0.0.1:8545`, 0 Alchemy CU)
    #[arg(long = "reth-rpc-url", visible_alias = "rpc-url")]
    pub reth_rpc_url: Option<String>,
    /// Optional pure first-block L0 cold-start cache directory (deletable anytime)
    #[arg(long)]
    pub l0_cache_dir: Option<PathBuf>,
    /// Optional deterministic committed-block stop cap
    #[arg(long)]
    pub max_blocks: Option<u64>,
    /// Replay window start block (inclusive)
    #[arg(long)]
    pub from_block: Option<u64>,
    /// Replay window end block (inclusive)
    #[arg(long)]
    pub to_block: Option<u64>,
    /// Ethereum chain ID (mainnet = 1)
    #[arg(long)]
    pub chain_id: Option<u64>,
    /// Deployed BotVM executor address (`0x...`)
    #[arg(long)]
    pub botvm_address: Option<String>,
    /// Deployed BotVM owner address (`0x...`)
    #[arg(long)]
    pub botvm_owner: Option<String>,
    /// Maximum hop depth for enumeration (`2..=6`)
    #[arg(long)]
    pub max_hops: Option<u32>,
    /// Emit structured JSON summary to stdout
    #[arg(long, default_value_t = false)]
    pub json: bool,
    /// Stage 1 Ready + Telemetry smoke verification without replaying journal records
    #[arg(long, default_value_t = false)]
    pub verify_ready_only: bool,
    /// Optional bounded wait (ms) before natural exit so OS `SIGTERM` graceful drain can be tested cleanly
    #[arg(long)]
    pub hold_for_signal_ms: Option<u64>,
    /// Run the offline 5-frame Stage 7A real-tool contract smoke harness into `--out-dir`/`--run-dir`
    #[arg(long, default_value_t = false)]
    pub stage7a_smoke: bool,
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
    /// Optional 100-block logs fixture directory (`logs.jsonl`) for Rule 4 touch integrity
    #[arg(long)]
    pub recent_100b_logs_fixture: Option<PathBuf>,
    /// Parquet store root directory
    #[arg(long)]
    pub parquet_store: Option<PathBuf>,
    /// Exit code 1 if any enabled:true family fails
    #[arg(long, default_value_t = false)]
    pub enforce_active: bool,
}
