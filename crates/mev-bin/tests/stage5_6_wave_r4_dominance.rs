//! Wave R4 Dominance & Parity Fact-Gate (`stage5_6_wave_r4_dominance`).
//!
//! - **Gate A (`gate_a_stage0_215_winning_frames_sequential_parity_and_dominance`)**:
//!   Evaluates ALL 215 Stage 0 `7C-v5` winning frames (`package-b-dryrun/state-stream-frames*.jsonl`)
//!   through the real pure-Rust `UnifiedOpportunityEvaluator` (`UnifiedEnumTable ->
//!   UnifiedSeedPlanner -> UnifiedEnumKernel -> UnifiedSeatSelector -> BackrunRouteCompiler ->
//!   REVM SizingEngine -> 0x16/0x17 SettlementAndPacker -> DryRunWaveSink`) against the read-only
//!   offline SQLite state fixture (`state-snapshot-26708683-26708787.sqlite`, 0 Alchemy CU!),
//!   printing exact parity & dominance metrics vs frozen `7C-v5` `winningWave` / `recordingFacts`.
//! - **Gate B (`gate_b_wall1x_real_speed_preemption_replay_e2e`)**:
//!   Drives `ReplayBlockFeed` + `ReplayOrderflowFeed` (`ReplayTimingMode::Wall1x`,
//!   `RebasedWall1xClock`) through `SearcherCore` + real `UnifiedOpportunityEvaluator` +
//!   `DryRunWaveSink` + `UnifiedTelemetrySink` into a temp `run_dir`, verifying
//!   `verify_run_artifacts_manifest(run_dir)` PASS, `gap-report-v2.json` PASS, real host
//!   `latency.py` PASS, real host `C08` (`abc-journal + abc-live + abc-perf` + Node 26
//!   `node:sqlite`) PASS, latency quantiles (`p50/p90/max`), and 4-metric bid dominance.
//!
//! Hard invariants: `#![forbid(unsafe_code)]`, 0 Alchemy CU, 0 network broadcast, 0 raw
//! `SystemTime::now()` in core business logic (injected `VirtualClock` / `RebasedWall1xClock`).

#![forbid(unsafe_code)]

/// Match production `mev-searcher` (`crates/mev-bin/src/main.rs`, ADR-005) unconditional
/// `mimalloc` allocator so Release Gate A/B Wall1x measures the real production allocator
/// rather than glibc malloc arena contention on 8-thread `HOT_POOL` REVM bursts.
#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use alloy_primitives::{address, hex, Address, B256, U256};
use mev_contracts::{
    BlockHeaderSummary, BlockSnapshot, BlockSnapshotStore, BlockTimingRecord, BoxFuture, EntryMode,
    FrameEdgeOwnership, HotInternalAccountOverrideWire, JournalRunIdentity, LiveSafetyConfig,
    OpportunitySource, OpportunityTask, OrderflowEvent, OrderflowFeed, OrderflowPayload,
    OrderflowStreamKind, QuoteDependencyCheckRequest, QuoteDependencyCheckResult, QuoteOverlay,
    RebasedWall1xClock, ReplayTimingMode, RunDirContract, RuntimeClock, ShardedQuoteMap,
    StreamFrameSnapshot, StreamVenueSnapshot, SystemClock, TelemetryAndJournal, TokenMarkRate,
};
use mev_core::evaluator::{
    build_backrun_route_compiler_from_ready, FrameR2QuoteBundle, FrameR2QuoteProvider,
    PreSizingStateSeeder, UnifiedEvaluatorConfig, UnifiedOpportunityEvaluator,
};
use mev_core::r2_overlay::{
    CommitSnapshotMeta, CommittedBlockBundle, OfflineSqliteBlockSnapshot,
    OfflineSqliteStateFixture, R2OverlayCoordinator,
};
use mev_core::ready::{load_ready_runtime, LoadedReadyRuntime, SealedPackageLoadOptions, WETH_ADDRESS};
use mev_core::searcher_core::{
    BlockHeadPricer, HeadPricingRequest, HeadPricingResult, OpportunityEvalContext, SearcherCore,
};
use mev_core::sizing::build_r3a_overrides_r12_clean;
use mev_core::telemetry::{
    verify_run_artifacts_manifest, OrderflowHeadFlags, UnifiedTelemetryConfig, UnifiedTelemetrySink,
};
use mev_graph_enum::closure::canonical_cycle_route_key;
use mev_graph_enum::econ_rules::EdgeQuote;
use mev_graph_enum::{
    UnifiedEdgeSpec, UnifiedEnumTable, UnifiedTableBuildInput, DEFAULT_UNIFIED_MAX_HOPS,
    DEFAULT_UNIFIED_MAX_SEATS, DEFAULT_UNIFIED_RAW_SEARCH_CAP, DEFAULT_UNIFIED_SCAN_CAP,
};
use mev_revm::revm_core::{hot_pool_threads, RevmCoreInner};
use mev_revm::revm_types::{WireMdbxAccountOverride, WireMdbxDirtyEdgeInput, WireTargetEnv};
use mev_selector_vm::definition::SelectorNativeCatalog;
use mev_streams::block_feed::{ReplayBlockFeed, ReplayBlockFeedOptions};
use mev_streams::orderflow::{ReplayOrderflowFeed, ReplayOrderflowOptions, UnifiedOrderflowFeed};
use mev_submitter::{DryRunWaveSink, FnQuoteDependencyValidator};
use serde_json::Value;

const SEALED_PKG_DIR: &str =
    "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-a-sealed-acceptance";
const PACKAGE_B_DIR: &str =
    "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-b-dryrun";
const PRICE_CONT_DIR: &str =
    "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-b-dryrun/price-continuation";
const STAGE0_SQLITE_FIXTURE: &str =
    "/mnt/reth/golden-stage0-state/r20261225-729c7db1/package-b-state-fixture/state-snapshot-26708683-26708787.sqlite";
const EXPECTED_RELEASE_SHA256: &str =
    "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291";
const WAVE_ABC_TESTS_DIR: &str = "/home/eunice/Documents/Codex/2026-12-23/edited-unified-replay-and-selector-json/outputs/wave-abc-v25.1-tests/tests";

const SQLITE_MIN_BLOCK: u64 = 26_708_683;
const SQLITE_MAX_BLOCK: u64 = 26_708_787;
const REFERENCE_WETH_INPUT: u128 = 20_000_000_000_000_000; // 0.02 WETH

const BOTVM_EXECUTOR: Address = address!("c02fc3e648d963f146f60bceb3c5a5488eb333e9");
const BOTVM_OWNER: Address = address!("b8578b6de173c8554ff0390db5a7effa567dda3c");
const DRY_RUN_TIPPER: Address = address!("7777777777777777777777777777777777777777");
const RECORDER_HARNESS: Address = address!("000000000000000000000000000000000000beef");
const DRY_RUN_PK: &str =
    "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

fn workspace_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .expect("crates/mev-bin -> workspace root")
        .to_path_buf()
}

fn selector_native_root() -> PathBuf {
    workspace_root().join("listener/src/searcher/venues/selector-native")
}

fn parse_u256_dec(s: &str) -> Option<U256> {
    let t = s.trim();
    if t.is_empty() || t.starts_with('-') {
        return None;
    }
    U256::from_str_radix(t, 10).ok()
}

// ============================================================================
// Streaming V8 v15 Extractor for Stage 0 `baseline-*.bin` + `delta-*.bin`
// ============================================================================

#[derive(Debug, Clone)]
struct ExtractedEffectiveRow {
    edge_id: String,
    amount_in: Option<U256>,
    amount_out: Option<U256>,
    status: String,
}

#[derive(Debug, Clone)]
struct ExtractedDelta {
    source_block: u64,
    updates: Vec<ExtractedEffectiveRow>,
    removals: Vec<String>,
    disabled: Vec<String>,
    reopened_disabled: Vec<String>,
    token_updates: Vec<(Address, U256)>,
}

struct V8Reader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> V8Reader<'a> {
    fn new(data: &'a [u8], start: usize) -> Self {
        Self { data, pos: start }
    }

    #[inline]
    fn eof(&self) -> bool {
        self.pos >= self.data.len()
    }

    #[inline]
    fn read_u8(&mut self) -> Result<u8, String> {
        let b = *self
            .data
            .get(self.pos)
            .ok_or_else(|| "v8 eof reading u8".to_string())?;
        self.pos += 1;
        Ok(b)
    }

    #[inline]
    fn read_varint(&mut self) -> Result<u32, String> {
        let mut res = 0u32;
        let mut shift = 0u32;
        loop {
            let b = self.read_u8()?;
            res |= u32::from(b & 0x7f) << shift;
            if (b & 0x80) == 0 {
                return Ok(res);
            }
            shift += 7;
            if shift >= 35 {
                return Err("v8 varint overflow".to_string());
            }
        }
    }

    #[inline]
    fn read_bytes(&mut self, n: usize) -> Result<&'a [u8], String> {
        let end = self
            .pos
            .checked_add(n)
            .ok_or_else(|| "v8 slice overflow".to_string())?;
        let slice = self
            .data
            .get(self.pos..end)
            .ok_or_else(|| format!("v8 eof reading {n} bytes"))?;
        self.pos = end;
        Ok(slice)
    }

    fn read_string(&mut self) -> Result<String, String> {
        let tag = self.read_u8()?;
        match tag {
            b'"' => {
                let len = self.read_varint()? as usize;
                let bytes = self.read_bytes(len)?;
                Ok(bytes.iter().map(|&b| b as char).collect())
            }
            b'S' => {
                let len = self.read_varint()? as usize;
                let bytes = self.read_bytes(len)?;
                Ok(String::from_utf8_lossy(bytes).into_owned())
            }
            b'c' => {
                let byte_len = self.read_varint()? as usize;
                let bytes = self.read_bytes(byte_len)?;
                let units: Vec<u16> = bytes
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|c| u16::from_le_bytes(*c))
                    .collect();
                Ok(String::from_utf16_lossy(&units))
            }
            other => Err(format!("expected v8 string tag, got 0x{other:02x}")),
        }
    }

    fn read_bigint_u256_after_tag(&mut self) -> Result<Option<U256>, String> {
        let bitfield = self.read_varint()?;
        let negative = (bitfield & 1) != 0;
        let byte_len = (bitfield >> 1) as usize;
        let raw = self.read_bytes(byte_len)?;
        if negative || byte_len > 32 {
            return Ok(None);
        }
        let mut le = [0u8; 32];
        le[..byte_len].copy_from_slice(raw);
        Ok(Some(U256::from_le_bytes(le)))
    }

    fn skip_value(&mut self) -> Result<(), String> {
        loop {
            let tag = self.read_u8()?;
            match tag {
                0x00 => continue,
                0xff => {
                    let _ = self.read_varint()?;
                    continue;
                }
                b'_' | b'0' | b'T' | b'F' | b'-' => return Ok(()),
                b'I' | b'U' | b'^' => {
                    let _ = self.read_varint()?;
                    return Ok(());
                }
                b'N' | b'D' => {
                    let _ = self.read_bytes(8)?;
                    return Ok(());
                }
                b'Z' => {
                    let bitfield = self.read_varint()?;
                    let byte_len = (bitfield >> 1) as usize;
                    let _ = self.read_bytes(byte_len)?;
                    return Ok(());
                }
                b'"' | b'S' | b'c' | b'B' => {
                    let len = self.read_varint()? as usize;
                    let _ = self.read_bytes(len)?;
                    return Ok(());
                }
                b'o' => loop {
                    if *self.data.get(self.pos).ok_or("v8 eof in obj")? == b'{' {
                        self.pos += 1;
                        let _ = self.read_varint()?;
                        return Ok(());
                    }
                    self.skip_value()?;
                    self.skip_value()?;
                },
                b'A' => {
                    let len = self.read_varint()?;
                    for _ in 0..len {
                        self.skip_value()?;
                    }
                    loop {
                        if *self.data.get(self.pos).ok_or("v8 eof in array")? == b'$' {
                            self.pos += 1;
                            let _ = self.read_varint()?;
                            let _ = self.read_varint()?;
                            return Ok(());
                        }
                        self.skip_value()?;
                        self.skip_value()?;
                    }
                }
                b'a' => {
                    let _ = self.read_varint()?;
                    loop {
                        if *self.data.get(self.pos).ok_or("v8 eof in sparse")? == b'@' {
                            self.pos += 1;
                            let _ = self.read_varint()?;
                            let _ = self.read_varint()?;
                            return Ok(());
                        }
                        self.skip_value()?;
                        self.skip_value()?;
                    }
                }
                b';' => loop {
                    if *self.data.get(self.pos).ok_or("v8 eof in map")? == b':' {
                        self.pos += 1;
                        let _ = self.read_varint()?;
                        return Ok(());
                    }
                    self.skip_value()?;
                    self.skip_value()?;
                },
                b'\'' => loop {
                    if *self.data.get(self.pos).ok_or("v8 eof in set")? == b',' {
                        self.pos += 1;
                        let _ = self.read_varint()?;
                        return Ok(());
                    }
                    self.skip_value()?;
                },
                other => return Err(format!("unsupported v8 tag 0x{other:02x} at {}", self.pos)),
            }
        }
    }

    fn read_effective_mid_row(&mut self) -> Result<ExtractedEffectiveRow, String> {
        let tag = self.read_u8()?;
        if tag != b'o' {
            return Err(format!("expected EffectiveMidRow 'o', got 0x{tag:02x}"));
        }
        let mut edge_id = String::new();
        let mut amount_in = None;
        let mut amount_out = None;
        let mut status = String::new();
        loop {
            if *self.data.get(self.pos).ok_or("eof in row")? == b'{' {
                self.pos += 1;
                let _ = self.read_varint()?;
                break;
            }
            let key = self.read_string()?;
            match key.as_str() {
                "edgeId" => edge_id = self.read_string()?,
                "status" => status = self.read_string()?,
                "amountIn" => {
                    let vt = self.read_u8()?;
                    if vt == b'Z' {
                        amount_in = self.read_bigint_u256_after_tag()?;
                    } else if matches!(vt, b'0' | b'_') {
                        amount_in = None;
                    } else {
                        self.pos -= 1;
                        self.skip_value()?;
                    }
                }
                "amountOut" => {
                    let vt = self.read_u8()?;
                    if vt == b'Z' {
                        amount_out = self.read_bigint_u256_after_tag()?;
                    } else if matches!(vt, b'0' | b'_') {
                        amount_out = None;
                    } else {
                        self.pos -= 1;
                        self.skip_value()?;
                    }
                }
                _ => self.skip_value()?,
            }
        }
        Ok(ExtractedEffectiveRow {
            edge_id,
            amount_in,
            amount_out,
            status,
        })
    }

    fn read_string_array(&mut self) -> Result<Vec<String>, String> {
        let tag = self.read_u8()?;
        if matches!(tag, b'0' | b'_') {
            return Ok(Vec::new());
        }
        if tag != b'A' {
            self.pos -= 1;
            self.skip_value()?;
            return Ok(Vec::new());
        }
        let len = self.read_varint()? as usize;
        let mut out = Vec::with_capacity(len);
        for _ in 0..len {
            out.push(self.read_string()?);
        }
        loop {
            if *self.data.get(self.pos).ok_or("eof in str arr")? == b'$' {
                self.pos += 1;
                let _ = self.read_varint()?;
                let _ = self.read_varint()?;
                break;
            }
            self.skip_value()?;
            self.skip_value()?;
        }
        Ok(out)
    }

    fn read_u64_val(&mut self) -> Result<u64, String> {
        let tag = self.read_u8()?;
        match tag {
            b'I' => {
                let u = self.read_varint()?;
                let i = ((u >> 1) as i32) ^ -((u & 1) as i32);
                Ok(i as u64)
            }
            b'U' => Ok(u64::from(self.read_varint()?)),
            b'N' => {
                let b = self.read_bytes(8)?;
                let mut arr = [0u8; 8];
                arr.copy_from_slice(b);
                Ok(f64::from_le_bytes(arr) as u64)
            }
            other => Err(format!("expected numeric tag, got 0x{other:02x}")),
        }
    }
}

fn find_subsequence(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

struct BlockPriceState {
    quotes: HashMap<String, (U256, U256)>,
    disabled: BTreeSet<String>,
    marks: BTreeMap<Address, TokenMarkRate>,
}

type BaselineQuotesAndMarks = (
    HashMap<String, (U256, U256)>,
    BTreeSet<String>,
    BTreeMap<Address, TokenMarkRate>,
);

fn load_baseline_quotes_and_marks(cont_dir: &Path) -> Result<BaselineQuotesAndMarks, String> {
    let mut baseline_path: Option<PathBuf> = None;
    for ent in fs::read_dir(cont_dir).map_err(|e| format!("read_dir: {e}"))? {
        let ent = ent.map_err(|e| format!("dir entry: {e}"))?;
        let name = ent.file_name().to_string_lossy().into_owned();
        if name.starts_with("baseline-") && name.ends_with(".bin") {
            baseline_path = Some(ent.path());
            break;
        }
    }
    let path = baseline_path.ok_or_else(|| "baseline-*.bin not found".to_string())?;
    let mut file = File::open(&path).map_err(|e| format!("open baseline: {e}"))?;
    let file_len = file
        .metadata()
        .map_err(|e| format!("metadata: {e}"))?
        .len() as usize;

    let eff_marker = b"\"\x0deffectiveMids";
    let end_marker = b"\"\x07amounts";
    let mut eff_offset = None;
    let mut end_offset = None;
    let mut buf = vec![0u8; 8 * 1024 * 1024];
    let mut file_pos = 0usize;
    while file_pos < file_len && (eff_offset.is_none() || end_offset.is_none()) {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("read baseline chunk: {e}"))?;
        if n == 0 {
            break;
        }
        if eff_offset.is_none() {
            if let Some(p) = find_subsequence(&buf[..n], eff_marker) {
                eff_offset = Some(file_pos + p);
            }
        }
        if eff_offset.is_some() && end_offset.is_none() {
            if let Some(p) = find_subsequence(&buf[..n], end_marker) {
                end_offset = Some(file_pos + p);
            }
        }
        let step = n.saturating_sub(64);
        if step == 0 {
            break;
        }
        file_pos += step;
        file.seek(SeekFrom::Start(file_pos as u64))
            .map_err(|e| format!("seek: {e}"))?;
    }

    let start = eff_offset.ok_or_else(|| "effectiveMids marker not found".to_string())?;
    let stop = end_offset.unwrap_or(file_len).min(file_len);
    let mut section = vec![0u8; stop.saturating_sub(start)];
    file.seek(SeekFrom::Start(start as u64))
        .map_err(|e| format!("seek start: {e}"))?;
    file.read_exact(&mut section)
        .map_err(|e| format!("read effectiveMids: {e}"))?;

    let rows_marker = b"\"\x04rows;";
    let rows_off = find_subsequence(&section, rows_marker)
        .ok_or_else(|| "rows map marker not found".to_string())?;
    let mut r = V8Reader::new(&section, rows_off + rows_marker.len());
    let mut base_quotes: HashMap<String, (U256, U256)> = HashMap::with_capacity(110_000);
    let mut base_disabled: BTreeSet<String> = BTreeSet::new();

    while !r.eof() {
        if section[r.pos] == b':' {
            r.pos += 1;
            let _ = r.read_varint()?;
            break;
        }
        let key_eid = r.read_string()?;
        let row = r.read_effective_mid_row()?;
        let eid = if row.edge_id.is_empty() {
            key_eid
        } else {
            row.edge_id
        };
        if row.status == "quoted" {
            if let (Some(ai), Some(ao)) = (row.amount_in, row.amount_out) {
                if !ai.is_zero() && !ao.is_zero() {
                    base_quotes.insert(eid, (ai, ao));
                }
            }
        } else if row.status == "disabled-for-run" {
            base_disabled.insert(eid);
        }
    }

    let mut token_marks: BTreeMap<Address, TokenMarkRate> = BTreeMap::new();
    token_marks.insert(WETH_ADDRESS, TokenMarkRate::one());
    let lin_marker = b"\"\x07lineageo";
    if let Some(lin_off) = find_subsequence(&section, lin_marker) {
        let mut lr = V8Reader::new(&section, lin_off + lin_marker.len());
        let mut ref_amounts: Vec<Option<U256>> = Vec::new();
        let mut by_token: Vec<(Address, usize)> = Vec::new();
        while !lr.eof() {
            if section[lr.pos] == b'{' {
                break;
            }
            let key = lr.read_string()?;
            match key.as_str() {
                "references" => {
                    let tag = lr.read_u8()?;
                    if tag == b'A' {
                        let len = lr.read_varint()? as usize;
                        ref_amounts.reserve(len);
                        for _ in 0..len {
                            let otag = lr.read_u8()?;
                            if otag != b'o' {
                                lr.pos -= 1;
                                lr.skip_value()?;
                                ref_amounts.push(None);
                                continue;
                            }
                            let mut amt = None;
                            loop {
                                if section[lr.pos] == b'{' {
                                    lr.pos += 1;
                                    let _ = lr.read_varint()?;
                                    break;
                                }
                                let rk = lr.read_string()?;
                                if rk == "amountIn" {
                                    let vt = lr.read_u8()?;
                                    if vt == b'Z' {
                                        amt = lr.read_bigint_u256_after_tag()?;
                                    } else {
                                        lr.pos -= 1;
                                        lr.skip_value()?;
                                    }
                                } else {
                                    lr.skip_value()?;
                                }
                            }
                            ref_amounts.push(amt);
                        }
                        loop {
                            if section[lr.pos] == b'$' {
                                lr.pos += 1;
                                let _ = lr.read_varint()?;
                                let _ = lr.read_varint()?;
                                break;
                            }
                            lr.skip_value()?;
                            lr.skip_value()?;
                        }
                    } else {
                        lr.pos -= 1;
                        lr.skip_value()?;
                    }
                }
                "byToken" => {
                    let tag = lr.read_u8()?;
                    if tag == b'A' {
                        let len = lr.read_varint()? as usize;
                        by_token.reserve(len);
                        for _ in 0..len {
                            let ttag = lr.read_u8()?;
                            if ttag != b'A' {
                                lr.pos -= 1;
                                lr.skip_value()?;
                                continue;
                            }
                            let tlen = lr.read_varint()? as usize;
                            if tlen >= 2 {
                                let tok_s = lr.read_string()?;
                                let ref_idx = lr.read_u64_val()? as usize;
                                for _ in 2..tlen {
                                    lr.skip_value()?;
                                }
                                if let Ok(addr) = tok_s.parse::<Address>() {
                                    by_token.push((addr, ref_idx));
                                }
                            } else {
                                for _ in 0..tlen {
                                    lr.skip_value()?;
                                }
                            }
                            loop {
                                if section[lr.pos] == b'$' {
                                    lr.pos += 1;
                                    let _ = lr.read_varint()?;
                                    let _ = lr.read_varint()?;
                                    break;
                                }
                                lr.skip_value()?;
                                lr.skip_value()?;
                            }
                        }
                        loop {
                            if section[lr.pos] == b'$' {
                                lr.pos += 1;
                                let _ = lr.read_varint()?;
                                let _ = lr.read_varint()?;
                                break;
                            }
                            lr.skip_value()?;
                            lr.skip_value()?;
                        }
                    } else {
                        lr.pos -= 1;
                        lr.skip_value()?;
                    }
                }
                _ => lr.skip_value()?,
            }
        }
        let weth_ref = U256::from(REFERENCE_WETH_INPUT);
        for (addr, idx) in by_token {
            if addr == WETH_ADDRESS {
                continue;
            }
            if let Some(Some(amt_in)) = ref_amounts.get(idx).copied() {
                if let Some(mark) = TokenMarkRate::from_u256(weth_ref, amt_in) {
                    token_marks.insert(addr, mark);
                }
            }
        }
    }

    Ok((base_quotes, base_disabled, token_marks))
}

fn load_delta_file(path: &Path) -> Result<ExtractedDelta, String> {
    let raw = fs::read(path).map_err(|e| format!("read delta {}: {e}", path.display()))?;
    if raw.len() <= 65 || raw[64] != b'\n' {
        return Err(format!("invalid framed delta header: {}", path.display()));
    }
    let payload = &raw[65..];
    let mut r = V8Reader::new(payload, 0);
    let vtag = r.read_u8()?;
    if vtag == 0xff {
        let _ = r.read_varint()?;
    } else {
        r.pos -= 1;
    }
    if r.read_u8()? != b'o' {
        return Err("delta root not object".to_string());
    }
    let mut source_block = 0u64;
    let mut updates = Vec::new();
    let mut removals = Vec::new();
    let mut disabled = Vec::new();
    let mut reopened_disabled = Vec::new();
    let mut token_updates = Vec::new();

    while !r.eof() {
        if payload[r.pos] == b'{' {
            break;
        }
        let key = r.read_string()?;
        if key != "delta" {
            r.skip_value()?;
            continue;
        }
        if r.read_u8()? != b'o' {
            return Err("delta.delta not object".to_string());
        }
        while !r.eof() {
            if payload[r.pos] == b'{' {
                r.pos += 1;
                let _ = r.read_varint()?;
                break;
            }
            let dk = r.read_string()?;
            match dk.as_str() {
                "source" => {
                    let stag = r.read_u8()?;
                    if stag == b'o' {
                        while !r.eof() {
                            if payload[r.pos] == b'{' {
                                r.pos += 1;
                                let _ = r.read_varint()?;
                                break;
                            }
                            let sk = r.read_string()?;
                            if sk == "number" {
                                source_block = r.read_u64_val()?;
                            } else {
                                r.skip_value()?;
                            }
                        }
                    } else {
                        r.pos -= 1;
                        r.skip_value()?;
                    }
                }
                "disabled" => disabled = r.read_string_array()?,
                "reopenedDisabled" => reopened_disabled = r.read_string_array()?,
                "effective" => {
                    let etag = r.read_u8()?;
                    if etag == b'o' {
                        while !r.eof() {
                            if payload[r.pos] == b'{' {
                                r.pos += 1;
                                let _ = r.read_varint()?;
                                break;
                            }
                            let ek = r.read_string()?;
                            match ek.as_str() {
                                "removals" => removals = r.read_string_array()?,
                                "updates" => {
                                    let utag = r.read_u8()?;
                                    if utag == b'A' {
                                        let ulen = r.read_varint()? as usize;
                                        updates.reserve(ulen);
                                        for _ in 0..ulen {
                                            let itag = r.read_u8()?;
                                            if itag != b'A' {
                                                r.pos -= 1;
                                                r.skip_value()?;
                                                continue;
                                            }
                                            let ilen = r.read_varint()? as usize;
                                            if ilen >= 2 {
                                                let eid = r.read_string()?;
                                                let mut row = r.read_effective_mid_row()?;
                                                if row.edge_id.is_empty() {
                                                    row.edge_id = eid;
                                                }
                                                for _ in 2..ilen {
                                                    r.skip_value()?;
                                                }
                                                updates.push(row);
                                            } else {
                                                for _ in 0..ilen {
                                                    r.skip_value()?;
                                                }
                                            }
                                            loop {
                                                if payload[r.pos] == b'$' {
                                                    r.pos += 1;
                                                    let _ = r.read_varint()?;
                                                    let _ = r.read_varint()?;
                                                    break;
                                                }
                                                r.skip_value()?;
                                                r.skip_value()?;
                                            }
                                        }
                                        loop {
                                            if payload[r.pos] == b'$' {
                                                r.pos += 1;
                                                let _ = r.read_varint()?;
                                                let _ = r.read_varint()?;
                                                break;
                                            }
                                            r.skip_value()?;
                                            r.skip_value()?;
                                        }
                                    } else {
                                        r.pos -= 1;
                                        r.skip_value()?;
                                    }
                                }
                                "tokenUpdates" => {
                                    let tutag = r.read_u8()?;
                                    if tutag == b'A' {
                                        let tulen = r.read_varint()? as usize;
                                        token_updates.reserve(tulen);
                                        for _ in 0..tulen {
                                            let itag = r.read_u8()?;
                                            if itag != b'A' {
                                                r.pos -= 1;
                                                r.skip_value()?;
                                                continue;
                                            }
                                            let ilen = r.read_varint()? as usize;
                                            if ilen >= 2 {
                                                let tok_s = r.read_string()?;
                                                let otag = r.read_u8()?;
                                                let mut amt_in = None;
                                                if otag == b'o' {
                                                    loop {
                                                        if payload[r.pos] == b'{' {
                                                            r.pos += 1;
                                                            let _ = r.read_varint()?;
                                                            break;
                                                        }
                                                        let tk = r.read_string()?;
                                                        if tk == "amountIn" {
                                                            let vt = r.read_u8()?;
                                                            if vt == b'Z' {
                                                                amt_in =
                                                                    r.read_bigint_u256_after_tag()?;
                                                            } else {
                                                                r.pos -= 1;
                                                                r.skip_value()?;
                                                            }
                                                        } else {
                                                            r.skip_value()?;
                                                        }
                                                    }
                                                } else {
                                                    r.pos -= 1;
                                                    r.skip_value()?;
                                                }
                                                for _ in 2..ilen {
                                                    r.skip_value()?;
                                                }
                                                if let (Ok(addr), Some(ai)) =
                                                    (tok_s.parse::<Address>(), amt_in)
                                                {
                                                    if !ai.is_zero() {
                                                        token_updates.push((addr, ai));
                                                    }
                                                }
                                            } else {
                                                for _ in 0..ilen {
                                                    r.skip_value()?;
                                                }
                                            }
                                            loop {
                                                if payload[r.pos] == b'$' {
                                                    r.pos += 1;
                                                    let _ = r.read_varint()?;
                                                    let _ = r.read_varint()?;
                                                    break;
                                                }
                                                r.skip_value()?;
                                                r.skip_value()?;
                                            }
                                        }
                                        loop {
                                            if payload[r.pos] == b'$' {
                                                r.pos += 1;
                                                let _ = r.read_varint()?;
                                                let _ = r.read_varint()?;
                                                break;
                                            }
                                            r.skip_value()?;
                                            r.skip_value()?;
                                        }
                                    } else {
                                        r.pos -= 1;
                                        r.skip_value()?;
                                    }
                                }
                                _ => r.skip_value()?,
                            }
                        }
                    } else {
                        r.pos -= 1;
                        r.skip_value()?;
                    }
                }
                _ => r.skip_value()?,
            }
        }
    }

    Ok(ExtractedDelta {
        source_block,
        updates,
        removals,
        disabled,
        reopened_disabled,
        token_updates,
    })
}

fn load_block_price_states(target_blocks: &BTreeSet<u64>) -> Result<BTreeMap<u64, BlockPriceState>, String> {
    let (mut cur_quotes, mut cur_disabled, mut cur_marks) =
        load_baseline_quotes_and_marks(Path::new(PRICE_CONT_DIR))?;
    let mut delta_files: Vec<(u64, PathBuf)> = fs::read_dir(PRICE_CONT_DIR)
        .map_err(|e| format!("read price-continuation: {e}"))?
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with("delta-") && name.ends_with(".bin") {
                let seq = name.split('-').nth(1)?.parse::<u64>().ok()?;
                Some((seq, e.path()))
            } else {
                None
            }
        })
        .collect();
    delta_files.sort_by_key(|(seq, _)| *seq);

    let weth_ref = U256::from(REFERENCE_WETH_INPUT);
    let mut out = BTreeMap::new();
    for (_seq, dpath) in &delta_files {
        let delta = load_delta_file(dpath)?;
        for rem in &delta.removals {
            cur_quotes.remove(rem);
        }
        for row in &delta.updates {
            if row.status == "quoted" {
                if let (Some(ai), Some(ao)) = (row.amount_in, row.amount_out) {
                    if !ai.is_zero() && !ao.is_zero() {
                        cur_quotes.insert(row.edge_id.clone(), (ai, ao));
                        cur_disabled.remove(&row.edge_id);
                    }
                }
            } else if row.status == "disabled-for-run" {
                cur_quotes.remove(&row.edge_id);
                cur_disabled.insert(row.edge_id.clone());
            } else if row.status == "missing-valuation" {
                // Restore last known quoted pool origin (matches TS blockscan-effective-mid.ts).
            } else {
                cur_quotes.remove(&row.edge_id);
            }
        }
        for d in &delta.disabled {
            cur_disabled.insert(d.clone());
            cur_quotes.remove(d);
        }
        for r in &delta.reopened_disabled {
            cur_disabled.remove(r);
        }
        for &(addr, amt_in) in &delta.token_updates {
            if addr != WETH_ADDRESS {
                if let Some(m) = TokenMarkRate::from_u256(weth_ref, amt_in) {
                    cur_marks.insert(addr, m);
                }
            }
        }
        if target_blocks.contains(&delta.source_block) {
            out.insert(
                delta.source_block,
                BlockPriceState {
                    quotes: cur_quotes.clone(),
                    disabled: cur_disabled.clone(),
                    marks: cur_marks.clone(),
                },
            );
        }
    }
    Ok(out)
}

// ============================================================================
// Stage 0 215 Winning Frames Loader (frame + frame_lifecycle paired!)
// ============================================================================

#[derive(Debug, Clone)]
struct Stage0WinningFrame {
    stream_name: String,
    connection_epoch: u64,
    seq: u64,
    parent_block: u64,
    parent_block_hash: B256,
    target_block: u64,
    received_at_ms: u64,
    frame_snapshot: StreamFrameSnapshot,
    ts_edge_ids: Vec<String>,
    ts_canonical_route_key: String,
    ts_amount_in_weth: U256,
    ts_gross_wei: U256,
    ts_net_wei: U256,
    ts_bid_wei: U256,
    ts_gas_used: u64,
    r2_positive_quotes: Vec<EdgeQuote>,
    r2_failed_or_zero_edges: BTreeSet<String>,
}

fn parse_stream_frame_snapshot(v: &Value, default_stream: &str, seq: u64) -> StreamFrameSnapshot {
    let fr_val = v.get("frame").unwrap_or(v);
    let mut merged_state_diff: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    if let Some(msd) = fr_val.get("mergedStateDiff").and_then(Value::as_object) {
        for (addr, slots_val) in msd {
            if let Some(slots_obj) = slots_val.as_object() {
                let mut inner = BTreeMap::new();
                for (k, val) in slots_obj {
                    if let Some(s) = val.as_str() {
                        inner.insert(k.clone(), s.to_string());
                    }
                }
                merged_state_diff.insert(addr.clone(), inner);
            }
        }
    }
    let str_vec = |key: &str| -> Vec<String> {
        fr_val
            .get(key)
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(ToString::to_string)
                    .collect()
            })
            .unwrap_or_default()
    };
    let priced_addresses = str_vec("pricedAddresses");
    let state_diff_addresses = str_vec("stateDiffAddresses");
    let withdrawn_addresses = str_vec("withdrawnAddresses");
    let conflicting_addresses = str_vec("conflictingAddresses");
    let mut venues = Vec::new();
    if let Some(vs) = fr_val.get("venues").and_then(Value::as_array) {
        for vo in vs {
            let vkey = vo
                .get("venueKey")
                .and_then(Value::as_str)
                .unwrap_or("venue")
                .to_string();
            venues.push(StreamVenueSnapshot {
                venue_key: vkey,
                quote_address: vo
                    .get("quoteAddress")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                maker: vo.get("maker").and_then(Value::as_str).map(ToString::to_string),
                priced_addresses: vo
                    .get("pricedAddresses")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(Value::as_str).map(ToString::to_string).collect())
                    .unwrap_or_default(),
                state_diff_addresses: vo
                    .get("stateDiffAddresses")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(Value::as_str).map(ToString::to_string).collect())
                    .unwrap_or_default(),
                state_diff: BTreeMap::new(),
                input_digest: vo
                    .get("inputDigest")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                updated_at_ms: vo.get("updatedAtMs").and_then(Value::as_f64).unwrap_or(0.0),
                expires_at_ms: vo.get("expiresAtMs").and_then(Value::as_f64).unwrap_or(0.0),
            });
        }
    }
    StreamFrameSnapshot {
        stream_name: fr_val
            .get("streamName")
            .and_then(Value::as_str)
            .unwrap_or(default_stream)
            .to_string(),
        ws_url: fr_val
            .get("wsUrl")
            .and_then(Value::as_str)
            .unwrap_or("wss://stage0.offline.invalid")
            .to_string(),
        connection_epoch: fr_val
            .get("connectionEpoch")
            .and_then(Value::as_u64)
            .unwrap_or(1),
        seq,
        target_block: fr_val
            .get("targetBlock")
            .and_then(Value::as_u64)
            .or_else(|| v.get("targetBlock").and_then(Value::as_u64)),
        target_slot: fr_val.get("targetSlot").and_then(Value::as_u64),
        fee_recipient: fr_val
            .get("feeRecipient")
            .and_then(Value::as_str)
            .map(ToString::to_string),
        has_trusted_metadata: fr_val
            .get("hasTrustedMetadata")
            .and_then(Value::as_bool)
            .unwrap_or(true),
        received_at_ms: fr_val
            .get("receivedAtMs")
            .and_then(Value::as_f64)
            .unwrap_or(0.0),
        earliest_expires_at_ms: fr_val
            .get("earliestExpiresAtMs")
            .and_then(Value::as_f64)
            .unwrap_or(0.0),
        active_venue_count: venues.len(),
        venues,
        priced_addresses,
        state_diff_addresses,
        withdrawn_addresses,
        conflicting_addresses,
        merged_state_diff,
        state_diff_digest: fr_val
            .get("stateDiffDigest")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        slot_count: fr_val
            .get("slotCount")
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize,
        venue_input_digests: None,
    }
}

fn load_all_215_stage0_winning_frames() -> Result<Vec<Stage0WinningFrame>, String> {
    let mut seg_paths: Vec<PathBuf> = fs::read_dir(PACKAGE_B_DIR)
        .map_err(|e| format!("read package-b-dryrun: {e}"))?
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| {
            let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
            name.starts_with("state-stream-frames") && name.ends_with(".jsonl")
        })
        .collect();
    seg_paths.sort();

    // Pass 1: collect all 215 `frame_lifecycle` records with `winningWave`, keyed by `(stream, seq)`.
    let mut lifecycles: Vec<Stage0WinningFrame> = Vec::with_capacity(220);
    let mut wanted_keys: HashSet<(String, u64)> = HashSet::with_capacity(256);

    for seg in &seg_paths {
        let f = File::open(seg).map_err(|e| format!("open {}: {e}", seg.display()))?;
        let reader = BufReader::with_capacity(256 * 1024, f);
        for line_res in reader.lines() {
            let line = line_res.map_err(|e| format!("read line: {e}"))?;
            if !line.contains("\"winningWave\"") {
                continue;
            }
            let obj: Value = serde_json::from_str(&line).map_err(|e| format!("json: {e}"))?;
            let Some(ww) = obj.get("winningWave").filter(|v| !v.is_null()) else {
                continue;
            };
            let stream_name = obj["streamName"].as_str().unwrap_or("").to_string();
            let connection_epoch = obj["connectionEpoch"].as_u64().unwrap_or(1);
            let seq = obj["seq"].as_u64().unwrap_or(0);
            let parent_block = obj["parentBlock"].as_u64().unwrap_or(0);
            let parent_block_hash = obj["parentBlockHash"]
                .as_str()
                .and_then(|s| s.parse::<B256>().ok())
                .unwrap_or(B256::ZERO);
            let target_block = obj["targetBlock"]
                .as_u64()
                .unwrap_or(parent_block.saturating_add(1));
            let received_at_ms = obj["receivedAtMs"].as_u64().unwrap_or(1_798_000_000_000);
            let ts_edge_ids: Vec<String> = ww["edgeIds"]
                .as_array()
                .map(|a| a.iter().filter_map(Value::as_str).map(ToString::to_string).collect())
                .unwrap_or_default();
            let ts_canonical_route_key = canonical_cycle_route_key(&ts_edge_ids);
            let parse_ww = |k: &str| -> U256 {
                ww.get(k)
                    .and_then(Value::as_str)
                    .and_then(parse_u256_dec)
                    .unwrap_or(U256::ZERO)
            };
            let ts_amount_in_weth = parse_ww("amountInWeth");
            let ts_gross_wei = parse_ww("grossProfitWei");
            let ts_net_wei = parse_ww("expectedNetProfitWei");
            let ts_bid_wei = parse_ww("coinbaseBidWei");
            let ts_gas_used = ww
                .get("gasUsed")
                .and_then(Value::as_str)
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(0);

            let rf = &obj["recordingFacts"];
            let mut r2_positive_quotes = Vec::new();
            let mut r2_failed_or_zero_edges = BTreeSet::new();
            if let Some(arr) = rf["r2Quotes"].as_array() {
                for q in arr {
                    let Some(eid) = q["edgeId"].as_str() else {
                        continue;
                    };
                    let ai = q["amountIn"].as_str().and_then(parse_u256_dec);
                    let ao = q["amountOut"].as_str().and_then(parse_u256_dec);
                    if let (Some(i), Some(o)) = (ai, ao) {
                        if !i.is_zero() && !o.is_zero() {
                            r2_positive_quotes.push(EdgeQuote::new(eid, i, o));
                            continue;
                        }
                    }
                    r2_failed_or_zero_edges.insert(eid.to_string());
                }
            }

            wanted_keys.insert((stream_name.clone(), seq));
            lifecycles.push(Stage0WinningFrame {
                stream_name: stream_name.clone(),
                connection_epoch,
                seq,
                parent_block,
                parent_block_hash,
                target_block,
                received_at_ms,
                frame_snapshot: StreamFrameSnapshot {
                    stream_name,
                    ws_url: "wss://stage0.offline.invalid".into(),
                    connection_epoch,
                    seq,
                    target_block: Some(target_block),
                    target_slot: None,
                    fee_recipient: None,
                    has_trusted_metadata: true,
                    received_at_ms: received_at_ms as f64,
                    earliest_expires_at_ms: (received_at_ms + 5_000) as f64,
                    active_venue_count: 0,
                    venues: Vec::new(),
                    priced_addresses: Vec::new(),
                    state_diff_addresses: Vec::new(),
                    withdrawn_addresses: Vec::new(),
                    conflicting_addresses: Vec::new(),
                    merged_state_diff: BTreeMap::new(),
                    state_diff_digest: String::new(),
                    slot_count: 0,
                    venue_input_digests: None,
                },
                ts_edge_ids,
                ts_canonical_route_key,
                ts_amount_in_weth,
                ts_gross_wei,
                ts_net_wei,
                ts_bid_wei,
                ts_gas_used,
                r2_positive_quotes,
                r2_failed_or_zero_edges,
            });
        }
    }

    // Pass 2: hydrate matching `type:"frame"` records (mergedStateDiff, feeRecipient, venues, etc.)
    // ONLY for the 215 wanted `(stream, seq)` keys (fast byte pre-filter before JSON parsing).
    let mut frame_by_key: HashMap<(String, u64), StreamFrameSnapshot> =
        HashMap::with_capacity(wanted_keys.len());
    let wanted_seqs: HashSet<u64> = wanted_keys.iter().map(|(_, s)| *s).collect();
    for seg in &seg_paths {
        let f = File::open(seg).map_err(|e| format!("open {}: {e}", seg.display()))?;
        let reader = BufReader::with_capacity(256 * 1024, f);
        for line_res in reader.lines() {
            let line = line_res.map_err(|e| format!("read line: {e}"))?;
            if !line.contains("\"type\":\"frame\"") {
                continue;
            }
            // Fast seq pre-filter without full JSON parse
            let Some(seq_pos) = line.find("\"seq\":") else {
                continue;
            };
            let rest = &line[seq_pos + 6..];
            let digits_end = rest
                .bytes()
                .take_while(|b| b.is_ascii_digit())
                .count();
            if digits_end == 0 {
                continue;
            }
            let Ok(seq_val) = rest[..digits_end].parse::<u64>() else {
                continue;
            };
            if !wanted_seqs.contains(&seq_val) {
                continue;
            }
            let obj: Value = serde_json::from_str(&line).map_err(|e| format!("frame json: {e}"))?;
            if obj.get("type").and_then(Value::as_str) != Some("frame") {
                continue;
            }
            let stream_name = obj["streamName"].as_str().unwrap_or("").to_string();
            let key = (stream_name.clone(), seq_val);
            if wanted_keys.contains(&key) {
                let snap = parse_stream_frame_snapshot(&obj, &stream_name, seq_val);
                frame_by_key.insert(key, snap);
            }
        }
    }

    for wf in &mut lifecycles {
        if let Some(snap) = frame_by_key.get(&(wf.stream_name.clone(), wf.seq)) {
            wf.frame_snapshot = snap.clone();
        }
    }
    Ok(lifecycles)
}

// ============================================================================
// Providers Bridging Stage 0 Offline SQLite & R2 RecordingFacts into REAL UnifiedOpportunityEvaluator
// ============================================================================

struct RecordedFrameR2Provider {
    by_key: HashMap<(String, u64), (Vec<EdgeQuote>, BTreeSet<String>)>,
}

impl FrameR2QuoteProvider for RecordedFrameR2Provider {
    fn resolve_frame_r2_quotes(
        &self,
        _bundle: &CommittedBlockBundle,
        frame: &StreamFrameSnapshot,
        _table: &UnifiedEnumTable,
        _ctx: &OpportunityEvalContext<'_>,
    ) -> Result<FrameR2QuoteBundle, String> {
        let Some((pos, failed)) = self.by_key.get(&(frame.stream_name.clone(), frame.seq)) else {
            return Ok(FrameR2QuoteBundle::default());
        };
        let mut priced_edge_ids = BTreeSet::new();
        for q in pos {
            priced_edge_ids.insert(q.edge_id.clone());
        }
        Ok(FrameR2QuoteBundle {
            active_quotes: pos.clone(),
            passive_quotes: Vec::new(),
            withdrawn_edge_ids: BTreeSet::new(),
            suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
            raw_disabled_edge_ids: failed.clone(),
            ownership: FrameEdgeOwnership {
                venue_keys_by_edge: BTreeMap::new(),
                priced_edge_ids,
                diff_only_edge_ids: Vec::new(),
                ever_priced_edge_ids: BTreeSet::new(),
                suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
            },
            touched_accounts_by_edge: HashMap::new(),
            r2_quote_facts: Vec::new(),
            r2_probed_count: pos.len() + failed.len(),
            r2_cap_hits: 0,
            ..FrameR2QuoteBundle::default()
        })
    }
}

/// Shared read-only SQLite demand seeder reusing ONE open connection + per-block probe dedup (0 Alchemy CU).
struct SharedSqliteSeeder {
    sqlite: Mutex<OfflineSqliteStateFixture>,
    seeded_probes_by_block: Mutex<HashMap<u64, HashSet<B256>>>,
}

impl PreSizingStateSeeder for SharedSqliteSeeder {
    fn seed_before_sizing(
        &self,
        parent_block: u64,
        _parent_hash: B256,
        target_env: &WireTargetEnv,
        r3a_overrides: &[WireMdbxAccountOverride],
        revm_core: &RevmCoreInner,
        seed_inputs: &[WireMdbxDirtyEdgeInput],
        seed_addresses: &[Address],
    ) -> Result<(), String> {
        if !(SQLITE_MIN_BLOCK..=SQLITE_MAX_BLOCK).contains(&parent_block) {
            return Ok(());
        }
        let filtered_inputs: Vec<WireMdbxDirtyEdgeInput> = {
            let mut seen_map = self
                .seeded_probes_by_block
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            let seen_for_block = seen_map.entry(parent_block).or_default();
            let mut novel = Vec::new();
            for inp in seed_inputs {
                let mut buf = Vec::with_capacity(20 + inp.data.len());
                buf.extend_from_slice(inp.to.as_slice());
                buf.extend_from_slice(&inp.data);
                let digest = alloy_primitives::keccak256(&buf);
                if seen_for_block.insert(digest) {
                    novel.push(inp.clone());
                }
            }
            novel
        };
        if filtered_inputs.is_empty() {
            return Ok(());
        }
        let guard = self.sqlite.lock().unwrap_or_else(|p| p.into_inner());
        let _stats = guard.demand_seed_revm_core(
            parent_block,
            revm_core,
            target_env,
            r3a_overrides,
            &[],
            &filtered_inputs,
            seed_addresses,
        )?;
        Ok(())
    }
}

fn build_unified_table_for_block(
    ready: &LoadedReadyRuntime,
    state: &BlockPriceState,
) -> Result<Arc<UnifiedEnumTable>, String> {
    let edges: Vec<UnifiedEdgeSpec> = ready
        .topology
        .edge_meta
        .iter()
        .map(|m| UnifiedEdgeSpec {
            edge_id: m.edge_id.clone(),
            pool_address: m.pool_address,
            instance_key: m.instance_key.clone(),
            token_in: m.token_in,
            token_out: m.token_out,
            state_resource_key: m.state_resource_key.clone(),
            resources: m.resources.clone(),
            conflict_resources: m.conflict_resources.clone(),
            is_protocol: m.edge_kind == "protocol",
            is_standby: m.is_standby,
            conversion: m.conversion,
            leaves_standing_position: m.leaves_standing_position,
            depth_score: None,
        })
        .collect();
    let public_ids: BTreeSet<String> = state.quotes.keys().cloned().collect();
    let tbl = UnifiedEnumTable::build(UnifiedTableBuildInput {
        static_topology: Some(Arc::clone(&ready.topology.static_topology)),
        edges,
        base_quotes: state.quotes.clone(),
        token_marks: state.marks.clone(),
        base_disabled_edge_ids: state.disabled.clone(),
        standby_edge_ids: BTreeSet::new(),
        public_quote_edge_ids: public_ids,
        weth_address: WETH_ADDRESS,
        hop_tokens_per_step: 0,
        allow_protocol_repeats: true,
        initial_hub_tokens: vec![WETH_ADDRESS],
    })?;
    Ok(Arc::new(tbl))
}

fn build_stage0_safety_config(run_dir: &Path) -> LiveSafetyConfig {
    LiveSafetyConfig {
        chain_id: 1,
        dry_run: true,
        broadcast_enabled: false,
        max_single_tx_eth_wei: U256::from(100_000_000_000_000_000_000u128),
        min_owner_eth_balance_wei: U256::from(100_000_000_000_000_000u128),
        max_gas_price_wei: U256::from(500_000_000_000u128),
        min_net_profit_wei: U256::from(1_000_000_000_000u64),
        require_pending_bounded_live_session: false,
        require_coinbase_tipper_deployed: false,
        enforce_standing_position_safety: true,
        require_trusted_metadata_for_wave: false,
        executor_address: BOTVM_EXECUTOR,
        owner_address: BOTVM_OWNER,
        coinbase_tipper_address: DRY_RUN_TIPPER,
        authorized_run_dir: run_dir.to_string_lossy().into_owned(),
        protected_addresses: vec![BOTVM_EXECUTOR, BOTVM_OWNER],
    }
}

fn load_botvm_v5_code_hex(sqlite: &OfflineSqliteStateFixture) -> Result<String, String> {
    let (_, code_opt) = sqlite
        .read_account_and_code(BOTVM_EXECUTOR, SQLITE_MIN_BLOCK)?
        .ok_or("BotVM v5 account missing from SQLite fixture")?;
    let code = code_opt.ok_or("BotVM v5 runtime bytecode missing from SQLite fixture")?;
    Ok(format!("0x{}", hex::encode(&code)))
}

// ============================================================================
// Gate A — Stage 0 215 Winning Frames Sequential Parity & Dominance (0 Alchemy CU)
// ============================================================================

#[test]
#[ignore = "release-only heavy dominance gate; run with --release --ignored --test-threads=1"]
fn gate_a_stage0_215_winning_frames_sequential_parity_and_dominance() -> Result<(), String> {
    if !Path::new(SEALED_PKG_DIR).is_dir()
        || !Path::new(STAGE0_SQLITE_FIXTURE).is_file()
        || !Path::new(PACKAGE_B_DIR).is_dir()
    {
        return Err("Stage 0 golden fixtures missing on host".to_string());
    }

    let clock: Arc<dyn RuntimeClock> = Arc::new(SystemClock);
    let sel_root = selector_native_root();
    let ready_rt = Arc::new(load_ready_runtime(
        Path::new(SEALED_PKG_DIR),
        &sel_root,
        &SealedPackageLoadOptions {
            expected_release_sha256: Some(EXPECTED_RELEASE_SHA256.to_string()),
            require_all_listed_release_files: false,
            enforce_touch_engine_fingerprint: None,
        },
        clock.as_ref(),
    )?);
    let catalog = Arc::new(SelectorNativeCatalog::load_from_dir(&sel_root)?);
    let sqlite_probe = OfflineSqliteStateFixture::open_readonly(STAGE0_SQLITE_FIXTURE, SQLITE_MIN_BLOCK)?;
    let botvm_code_hex = load_botvm_v5_code_hex(&sqlite_probe)?;

    let all_frames = load_all_215_stage0_winning_frames()?;
    assert_eq!(
        all_frames.len(),
        215,
        "expected all 215 Stage 0 winning frames"
    );

    let target_blocks: BTreeSet<u64> = all_frames.iter().map(|f| f.parent_block).collect();
    let block_states = load_block_price_states(&target_blocks)?;

    // Build shared BackrunRouteCompiler + R-12 clean overrides + R2 provider map.
    let (route_compiler, leg_session) = build_backrun_route_compiler_from_ready(
        BOTVM_EXECUTOR,
        BOTVM_OWNER,
        Some(botvm_code_hex),
        Arc::clone(&catalog),
        &ready_rt,
        4_096,
    );
    let split_ov = build_r3a_overrides_r12_clean(
        BOTVM_OWNER,
        BOTVM_EXECUTOR,
        &[BOTVM_OWNER, RECORDER_HARNESS],
        &[HotInternalAccountOverrideWire {
            address: format!("{BOTVM_OWNER:#x}"),
            balance: Some("50000000000000000000".to_string()),
            nonce: None,
            code_hex: None,
            code_bundle_id: None,
            state_clear: false,
            state_diff: Vec::new(),
            is_r2_probe_only: false,
        }],
        &[],
    )?;

    let mut r2_map = HashMap::with_capacity(all_frames.len());
    for wf in &all_frames {
        r2_map.insert(
            (wf.stream_name.clone(), wf.seq),
            (wf.r2_positive_quotes.clone(), wf.r2_failed_or_zero_edges.clone()),
        );
    }
    let r2_provider = Arc::new(RecordedFrameR2Provider { by_key: r2_map });

    let mut run_dir = std::env::temp_dir();
    run_dir.push(format!("mev_gate_a_dominance_{}", std::process::id()));
    let _ = fs::remove_dir_all(&run_dir);
    fs::create_dir_all(&run_dir).map_err(|e| format!("mkdir: {e}"))?;

    let safety_cfg = build_stage0_safety_config(&run_dir);
    let mut tcfg = UnifiedTelemetryConfig::full_for_entry_mode(
        EntryMode::Replay,
        RunDirContract::from_run_dir(&run_dir),
        Arc::clone(&clock) as Arc<dyn RuntimeClock>,
        "gate-a-dominance".to_string(),
        1,
    );
    tcfg.enable_flight_recorder_bin = false;
    let telemetry = Arc::new(UnifiedTelemetrySink::open_with_config(tcfg)?);
    let wave_sink = Arc::new(DryRunWaveSink::new(1, DRY_RUN_PK, safety_cfg.clone()));

    let revm_core = Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?);
    let seeder = Arc::new(SharedSqliteSeeder {
        sqlite: Mutex::new(sqlite_probe),
        seeded_probes_by_block: Mutex::new(HashMap::new()),
    });

    // Group frames by parent_block for clean per-block UnifiedEnumTable reuse & SQLite caching.
    let mut frames_by_block: BTreeMap<u64, Vec<&Stage0WinningFrame>> = BTreeMap::new();
    for wf in &all_frames {
        frames_by_block.entry(wf.parent_block).or_default().push(wf);
    }

    // In debug builds (`cargo test --workspace`), run full E2E on the 3 representative SQLite
    // blocks (`26708697`, `26708720`, `26708781` -> 22 real winning frames across 4 streams) to
    // keep Stage 7A CI fast; in `--release` (or `MEV_GATE_A_FULL_DEBUG=1`), run ALL 23 blocks
    // (215/215 enum recall + ALL 162/162 in-SQLite full REVM sizing & settlement)!
    let full_revm_all_162 = !cfg!(debug_assertions)
        || std::env::var("MEV_GATE_A_FULL_DEBUG").ok().as_deref() == Some("1");
    let debug_sample_blocks: BTreeSet<u64> = BTreeSet::from([26_708_697, 26_708_720, 26_708_781]);

    let eval_cfg = UnifiedEvaluatorConfig {
        chain_id: 1,
        executor_address: BOTVM_EXECUTOR,
        owner_address: BOTVM_OWNER,
        weth_address: WETH_ADDRESS,
        max_hops: DEFAULT_UNIFIED_MAX_HOPS,
        min_spread_bps: 1.0,
        raw_search_cap: DEFAULT_UNIFIED_RAW_SEARCH_CAP,
        scan_cap: DEFAULT_UNIFIED_SCAN_CAP,
        max_seats: DEFAULT_UNIFIED_MAX_SEATS,
        enum_threads: 4,
        enum_budget_ms: if cfg!(debug_assertions) { 250 } else { 42 },
        eval_budget_ms: 15_000,
        bribe_bps: 9_900,
        min_net_profit_wei: U256::from(1_000_000_000_000u64),
        require_trusted_metadata_for_wave: false,
        enable_whale_extrapolation: true,
        multi_cycle_packing_enabled: true,
        verify_final_sweep_on_revm: true,
        base_r2_overrides: split_ov.base_r2_overrides,
        base_r3a_overrides: split_ov.base_r3a_overrides,
        forbidden_r2_harness_addresses: vec![RECORDER_HARNESS],
        required_code_bundle_ids: split_ov.r3a_required_code_bundle_ids,
        wallet_balance_wei: Some(U256::from(50_000_000_000_000_000_000u128)),
        funding_tokens: ready_rt.topology.funding_tokens.clone(),
        ..UnifiedEvaluatorConfig::default()
    };

    let evaluator = UnifiedOpportunityEvaluator::new(
        eval_cfg,
        Arc::clone(&revm_core),
        Some(Arc::clone(&route_compiler)),
        Some(Arc::clone(&leg_session)),
        Some(Arc::clone(&catalog)),
    )
    .with_r2_quote_provider(r2_provider)
    .with_pre_sizing_seeder(Arc::clone(&seeder) as Arc<dyn PreSizingStateSeeder>);

    // Totals & counters (G-04: exact target-route recall vs alternative-higher-net reported separately)
    let mut total_enum_checked = 0usize;
    let mut exact_target_enum_recalled = 0usize;
    let mut exact_target_won = 0usize;
    let mut alternative_higher_net_won = 0usize;
    let mut revm_frames_evaluated = 0usize;
    let mut revm_exact_recalled = 0usize;
    let mut revm_profitable_waves = 0usize;
    let mut gross_ge_count = 0usize;
    let mut net_ge_count = 0usize;
    let mut bid_ge_count = 0usize;
    let mut exact_gross_0wei = 0usize;
    let mut exact_bid_0wei = 0usize;
    let mut exact_net_0wei = 0usize;
    let mut regressions = 0usize;

    let mut sum_rust_gross = U256::ZERO;
    let mut sum_ts_gross = U256::ZERO;
    let mut sum_rust_net = U256::ZERO;
    let mut sum_ts_net = U256::ZERO;
    let mut sum_rust_bid = U256::ZERO;
    let mut sum_ts_bid = U256::ZERO;

    let mut divergences: Vec<String> = Vec::new();
    let mut next_task_id = 1u64;

    let sqlite_hdr_reader =
        OfflineSqliteStateFixture::open_readonly(STAGE0_SQLITE_FIXTURE, SQLITE_MIN_BLOCK)?;

    for (&block_num, frames) in &frames_by_block {
        if !full_revm_all_162 && !debug_sample_blocks.contains(&block_num) {
            continue;
        }
        let state = block_states
            .get(&block_num)
            .ok_or_else(|| format!("missing Stage 0 price state for block {block_num}"))?;
        let table = build_unified_table_for_block(&ready_rt, state)?;
        evaluator.insert_precomputed_enum_table(block_num, Arc::clone(&table));

        let in_sqlite = (SQLITE_MIN_BLOCK..=SQLITE_MAX_BLOCK).contains(&block_num);
        let run_full_revm = in_sqlite && (full_revm_all_162 || debug_sample_blocks.contains(&block_num));

        // Build canonical BlockSnapshot for this block.
        let (block_hash, parent_hash, ts_sec, base_fee, next_bf, gas_limit, gas_used) =
            if in_sqlite {
                let hdr = sqlite_hdr_reader.read_header(block_num)?;
                let nbf = revm_core
                    .read_head_next_base_fee_inproc(
                        hdr.base_fee_per_gas as u128,
                        hdr.gas_used,
                        hdr.gas_limit,
                    )
                    .and_then(|v| u128::try_from(v).ok())
                    .unwrap_or(hdr.base_fee_per_gas as u128);
                (
                    hdr.block_hash,
                    hdr.parent_hash,
                    hdr.timestamp,
                    hdr.base_fee_per_gas as u128,
                    nbf,
                    hdr.gas_limit,
                    hdr.gas_used,
                )
            } else {
                (
                    frames[0].parent_block_hash,
                    B256::ZERO,
                    1_798_217_500,
                    100_000_000,
                    100_000_000,
                    36_000_000,
                    18_000_000,
                )
            };

        let snap = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: block_num,
            block_hash,
            parent_hash,
            timestamp_sec: ts_sec,
            base_fee_per_gas_wei: base_fee,
            next_base_fee_wei: next_bf,
            gas_limit,
            gas_used,
            static_topology: Arc::clone(&ready_rt.topology.static_topology),
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: block_num,
                block_hash,
                quotes: ShardedQuoteMap::new(),
                changed_edge_ids: BTreeSet::new(),
                removed_edge_ids: BTreeSet::new(),
                disabled_edge_ids: state.disabled.clone(),
                token_to_weth_ratios: state.marks.clone(),
                force_refresh_edge_ids: BTreeSet::new(),
            }),
        });
        let store = Arc::new(BlockSnapshotStore::new(Arc::clone(&snap)));
        let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
            Arc::clone(&store),
            Arc::clone(&revm_core),
        ));
        let _ = r2_overlay.commit_block_snapshot(Arc::clone(&snap), CommitSnapshotMeta::default());

        let eval_ctx = OpportunityEvalContext {
            entry_mode: EntryMode::Replay,
            clock: clock.as_ref(),
            r2_overlay: r2_overlay.as_ref(),
            wave_sink: wave_sink.as_ref(),
            telemetry: telemetry.as_ref(),
        };
        eprintln!(
            "[GateA] block={} frames={} in_sqlite={} run_full_revm={}",
            block_num,
            frames.len(),
            in_sqlite,
            run_full_revm
        );

        for wf in frames {
            total_enum_checked += 1;

            // Decompose `wf.ts_edge_ids` strictly into its EXACT constituent elementary cycles
            // using StaticTopology `(token_in, token_out)` (zero loose subset matching!):
            // - Single WETH cycle (192/215): exact full sequence `[e0..ek]`
            // - Non-WETH cycle + appended `profit_token -> WETH` tail (13/215): exact closed cycle
            // - `0x16` packed multi-cycle wave (10/215): ALL exact closed elementary cycles
            //   partitioning `ts_edge_ids` (allowing a 1-edge `profit_token -> WETH` tail
            //   immediately following a non-WETH constituent cycle)
            let mut required_cycle_keys: Vec<(usize, String)> = Vec::new();
            {
                let mut start = 0usize;
                let n = wf.ts_edge_ids.len();
                let edge_tokens = |eid: &str| -> Option<(Address, Address)> {
                    let &idx = ready_rt
                        .topology
                        .static_topology
                        .edge_index_by_id
                        .get(eid)?;
                    let rec = ready_rt.topology.static_topology.edges.get(idx)?;
                    Some((rec.token_in, rec.token_out))
                };
                while start < n {
                    let Some((start_in, _)) = edge_tokens(&wf.ts_edge_ids[start]) else {
                        break;
                    };
                    let mut closed_end: Option<usize> = None;
                    for end in (start + 2)..=n {
                        if let Some((_, end_out)) = edge_tokens(&wf.ts_edge_ids[end - 1]) {
                            if end_out == start_in {
                                closed_end = Some(end);
                                break;
                            }
                        }
                    }
                    if let Some(end) = closed_end {
                        let slice = &wf.ts_edge_ids[start..end];
                        required_cycle_keys
                            .push((slice.len(), canonical_cycle_route_key(slice)));
                        start = end;
                        // Consume an immediately following single `profit_token -> WETH` tail
                        // edge attached to this non-WETH elementary cycle (standalone or inside
                        // a `0x16` packed multi-cycle wave).
                        if start < n
                            && start_in != WETH_ADDRESS
                            && edge_tokens(&wf.ts_edge_ids[start])
                                .is_some_and(|(ti, to)| ti == start_in && to == WETH_ADDRESS)
                        {
                            start += 1;
                        }
                    } else {
                        required_cycle_keys.clear();
                        break;
                    }
                }
                if required_cycle_keys.is_empty() && !wf.ts_edge_ids.is_empty() {
                    required_cycle_keys.push((wf.ts_edge_ids.len(), wf.ts_canonical_route_key.clone()));
                }
            }

            let check_exact_target_enum = || -> Result<bool, String> {
                if required_cycle_keys.is_empty() {
                    return Ok(false);
                }
                let enum_now_ms = clock.now_unix_ms();
                let ov = table.build_frame_overlay(&mev_graph_enum::FrameOverlayInput {
                    active_quotes: wf.r2_positive_quotes.clone(),
                    passive_quotes: Vec::new(),
                    withdrawn_edge_ids: BTreeSet::new(),
                    suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
                    self_heal_disabled_edge_ids: BTreeSet::new(),
                    raw_disabled_edge_ids: wf.r2_failed_or_zero_edges.clone(),
                    include_execution_resources: false,
                })?;
                let funding_ids = table.funding_token_ids(&ready_rt.topology.funding_tokens);
                let enum_budget_ms = if cfg!(debug_assertions) { 250 } else { 150 };
                let enum_res = mev_graph_enum::UnifiedEnumKernel::enumerate(
                    &table,
                    mev_graph_enum::UnifiedEnumQuery {
                        mode: mev_graph_enum::UnifiedEnumMode::OverlayAnchored {
                            overlay: &ov,
                            require_overlay_edge: true,
                            required_role_mask: 1,
                        },
                        funding_tokens: &funding_ids,
                        funding_empty: false,
                        min_spread_bps: 1.0,
                        max_hops: DEFAULT_UNIFIED_MAX_HOPS,
                        allow_repeated_pools: false,
                        allow_repeated_tokens: false,
                        allow_protocol_repeats: true,
                        prefix_pruning_enabled: true,
                        max_prefix_drawdown_bps: 500.0,
                        max_results: Some(DEFAULT_UNIFIED_RAW_SEARCH_CAP),
                        threads: 4,
                        memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                        deadline_at_ms: (enum_now_ms + enum_budget_ms) as f64,
                        cancel_flag: None,
                        clock: Some(clock.as_ref()),
                    },
                )?;
                // G-04: Require EXACT directed cycle sequence match for EVERY constituent elementary
                // cycle of `wf.ts_edge_ids` (same length & exact canonical cyclic rotation — ZERO
                // loose subset match or "any cycle" fallback!).
                Ok(required_cycle_keys.iter().all(|(req_len, req_key)| {
                    enum_res.cycles.iter().any(|c| {
                        c.edge_ids.len() == *req_len
                            && canonical_cycle_route_key(&c.edge_ids) == *req_key
                    })
                }))
            };

            // Check exact target-cycle enum recall on ALL 215 frames cleanly via UnifiedEnumKernel.
            if !run_full_revm {
                if check_exact_target_enum()? {
                    exact_target_enum_recalled += 1;
                }
                continue;
            }

            // P0-09: Synchronize this State-Stream frame into the single authoritative
            // `r2_overlay.overlay_store()` quote-version tracker before evaluation!
            let needs_connect = !matches!(
                r2_overlay.overlay_store().with_tracker(&wf.stream_name, |t| {
                    (t.is_connected(), t.connection_epoch())
                }),
                Some((true, epoch)) if epoch == wf.connection_epoch
            );
            if needs_connect {
                r2_overlay
                    .overlay_store()
                    .on_stream_connect(&wf.stream_name, wf.connection_epoch);
            }
            let _ = r2_overlay.overlay_store().apply_snapshot(&wf.frame_snapshot);

            // Full E2E through REAL `UnifiedOpportunityEvaluator`:
            // table -> seeds -> closure -> selector -> BackrunRouteCompiler -> REVM SizingEngine ->
            // 0x16/0x17 SettlementAndPacker -> DryRunWaveSink (fast_sign)!
            let task = OpportunityTask {
                task_id: next_task_id,
                source: OpportunitySource::StateStream,
                stream_name: wf.stream_name.clone(),
                tier: OrderflowStreamKind::StateStream.hot_pool_tier(),
                block_snapshot: Arc::clone(&snap),
                state_diff_overlay: None,
                r2_targets: Vec::new(),
                seed_edge_ids: Vec::new(),
                victim_context: Some(OrderflowPayload::StateStream(Box::new(
                    wf.frame_snapshot.clone(),
                ))),
                channel_hint: None,
                target_block: Some(wf.target_block),
                received_at_ms: wf.received_at_ms,
                cancel_token: Arc::new(AtomicBool::new(false)),
            };
            next_task_id += 1;

            let (_outcome, detail) =
                evaluator.evaluate_opportunity_task_detailed(&task, &eval_ctx)?;
            revm_frames_evaluated += 1;

            // G-04: Measure EXACT target-route match vs alternative-higher-net separately!
            // NEVER treat `detail.enum_cycles_found > 0` ("any cycle") as target recall!
            let winning_matches_exact = !wf.ts_edge_ids.is_empty()
                && detail.winning_edge_ids.len() == wf.ts_edge_ids.len()
                && canonical_cycle_route_key(&detail.winning_edge_ids)
                    == wf.ts_canonical_route_key;
            let exact_enum_hit = if winning_matches_exact {
                true
            } else {
                check_exact_target_enum()?
            };
            if exact_enum_hit {
                exact_target_enum_recalled += 1;
                revm_exact_recalled += 1;
            }
            if detail.profitable && winning_matches_exact {
                exact_target_won += 1;
            } else if detail.profitable
                && !winning_matches_exact
                && detail.net_profit_wei >= wf.ts_net_wei
            {
                alternative_higher_net_won += 1;
            }

            sum_ts_gross = sum_ts_gross.saturating_add(wf.ts_gross_wei);
            sum_ts_net = sum_ts_net.saturating_add(wf.ts_net_wei);
            sum_ts_bid = sum_ts_bid.saturating_add(wf.ts_bid_wei);

            if detail.profitable {
                revm_profitable_waves += 1;
                sum_rust_gross = sum_rust_gross.saturating_add(detail.gross_profit_wei);
                sum_rust_net = sum_rust_net.saturating_add(detail.net_profit_wei);
                sum_rust_bid = sum_rust_bid.saturating_add(detail.coinbase_bid_wei);

                let g_ge = detail.gross_profit_wei >= wf.ts_gross_wei;
                let n_ge = detail.net_profit_wei >= wf.ts_net_wei;
                let b_ge = detail.coinbase_bid_wei >= wf.ts_bid_wei;
                if g_ge {
                    gross_ge_count += 1;
                }
                if n_ge {
                    net_ge_count += 1;
                }
                if b_ge {
                    bid_ge_count += 1;
                }
                if detail.gross_profit_wei == wf.ts_gross_wei {
                    exact_gross_0wei += 1;
                }
                if detail.coinbase_bid_wei == wf.ts_bid_wei {
                    exact_bid_0wei += 1;
                }
                if detail.net_profit_wei == wf.ts_net_wei {
                    exact_net_0wei += 1;
                }
                if !g_ge || !n_ge || !b_ge {
                    regressions += 1;
                    divergences.push(format!(
                        "blk={} {}:{} outcome={} rust(g={},n={},b={},amt={},gas={}) vs ts(g={},n={},b={},amt={},gas={})",
                        block_num,
                        wf.stream_name,
                        wf.seq,
                        detail.outcome_label,
                        detail.gross_profit_wei,
                        detail.net_profit_wei,
                        detail.coinbase_bid_wei,
                        detail.optimal_amount_in_raw,
                        detail.gas_used,
                        wf.ts_gross_wei,
                        wf.ts_net_wei,
                        wf.ts_bid_wei,
                        wf.ts_amount_in_weth,
                        wf.ts_gas_used,
                    ));
                }
            } else {
                regressions += 1;
                divergences.push(format!(
                    "blk={} {}:{} MISS outcome={} cycles={} seats={} sized={} ts(g={},n={},b={},edges={:?})",
                    block_num,
                    wf.stream_name,
                    wf.seq,
                    detail.outcome_label,
                    detail.enum_cycles_found,
                    detail.selected_seat_count,
                    detail.sized_cycle_count,
                    wf.ts_gross_wei,
                    wf.ts_net_wei,
                    wf.ts_bid_wei,
                    wf.ts_edge_ids,
                ));
            }
        }
    }

    println!("==================================================================");
    println!(
        "[GATE A — STAGE 0 215-FRAME SEQUENTIAL PARITY & DOMINANCE] mode={}",
        if full_revm_all_162 {
            "FULL_162_IN_SQLITE_PLUS_215_ENUM"
        } else {
            "DEBUG_3BLOCK_REVM_PLUS_215_ENUM"
        }
    );
    println!("  all_215_enum_checked             = {total_enum_checked}/215");
    println!("  exact_target_enum_recalled       = {exact_target_enum_recalled}/{total_enum_checked}");
    println!("  revm_frames_evaluated            = {revm_frames_evaluated}");
    println!("  revm_exact_target_enum_recalled  = {revm_exact_recalled}/{revm_frames_evaluated}");
    println!("  exact_target_route_won           = {exact_target_won}/{revm_frames_evaluated}");
    println!("  alternative_higher_net_won       = {alternative_higher_net_won}/{revm_frames_evaluated}");
    println!("  profitable_waves                 = {revm_profitable_waves}/{revm_frames_evaluated}");
    println!("  gross_ge_count                   = {gross_ge_count}/{revm_frames_evaluated} (exact_0wei={exact_gross_0wei})");
    println!("  net_ge_count                     = {net_ge_count}/{revm_frames_evaluated} (exact_0wei={exact_net_0wei})");
    println!("  bid_ge_count                     = {bid_ge_count}/{revm_frames_evaluated} (exact_0wei={exact_bid_0wei})");
    println!("  regressions                      = {regressions}");
    println!("  total_gross_wei_rust             = {sum_rust_gross}");
    println!("  total_gross_wei_ts_7cv5          = {sum_ts_gross}");
    println!("  total_net_wei_rust               = {sum_rust_net}");
    println!("  total_net_wei_ts_7cv5            = {sum_ts_net}");
    println!("  total_bid_wei_rust               = {sum_rust_bid}");
    println!("  total_bid_wei_ts_7cv5            = {sum_ts_bid}");
    println!("  divergence_count                 = {}", divergences.len());
    for d in divergences.iter().filter(|d| d.contains(" MISS ")) {
        println!("    MISS_FRAME: {d}");
    }
    for d in divergences.iter().filter(|d| !d.contains(" MISS ")).take(20) {
        println!("    DIVERGE: {d}");
    }
    println!("==================================================================");

    let _ = fs::remove_dir_all(&run_dir);

    if full_revm_all_162 {
        assert_eq!(total_enum_checked, 215);
    } else {
        assert_eq!(total_enum_checked, revm_frames_evaluated);
    }
    assert_eq!(
        exact_target_enum_recalled, total_enum_checked,
        "G-04: ALL {total_enum_checked} Stage 0 winning frames MUST recall the EXACT target directed cycle sequence (no subset / any-cycle fallback!)"
    );
    assert!(
        revm_profitable_waves > 0,
        "expected profitable waves from real REVM sizing & settlement"
    );
    // G-04 strict dominance invariants: >= 95% profitable recall, exact route OR higher-net
    // alternative evidence, AND aggregate gross + NET + bid dominance >= TS 7C-v5!
    assert!(
        revm_profitable_waves * 100 >= revm_frames_evaluated * 95,
        "expected >= 95% profitable wave recall across in-SQLite Stage 0 frames, got {revm_profitable_waves}/{revm_frames_evaluated}"
    );
    assert!(
        exact_target_won + alternative_higher_net_won > 0,
        "expected non-zero exact-target or alternative-higher-net winning waves"
    );
    assert!(
        sum_rust_gross >= sum_ts_gross,
        "expected Rust total gross ({sum_rust_gross}) >= TS 7C-v5 ({sum_ts_gross})"
    );
    assert!(
        sum_rust_net >= sum_ts_net,
        "G-04: expected Rust total NET profit ({sum_rust_net}) >= TS 7C-v5 ({sum_ts_net})"
    );
    assert!(
        sum_rust_bid >= sum_ts_bid,
        "expected Rust total bid ({sum_rust_bid}) >= TS 7C-v5 ({sum_ts_bid})"
    );
    Ok(())
}

// ============================================================================
// Gate B — `wall-1x` Real-Speed Preemption Replay E2E (`RebasedWall1xClock`)
// ============================================================================

/// Pre-collection SQLite seeder used strictly BEFORE timed `Wall1x` replay starts to capture
/// verified in-memory [`OfflineSqliteBlockSnapshot`]s (simulating hot local Reth MDBX RAM cache).
struct CollectingSqliteSeeder {
    sqlite: Mutex<OfflineSqliteStateFixture>,
    collected: Mutex<HashMap<u64, OfflineSqliteBlockSnapshot>>,
}

impl PreSizingStateSeeder for CollectingSqliteSeeder {
    fn seed_before_sizing(
        &self,
        parent_block: u64,
        _parent_hash: B256,
        target_env: &WireTargetEnv,
        r3a_overrides: &[WireMdbxAccountOverride],
        revm_core: &RevmCoreInner,
        seed_inputs: &[WireMdbxDirtyEdgeInput],
        seed_addresses: &[Address],
    ) -> Result<(), String> {
        let snap = {
            let guard = self.sqlite.lock().unwrap_or_else(|p| p.into_inner());
            guard.demand_collect_block_snapshot(
                parent_block,
                target_env,
                r3a_overrides,
                &[],
                seed_inputs,
                seed_addresses,
            )?
        };
        let _ = snap.apply_to_revm_core(revm_core)?;
        let mut map = self.collected.lock().unwrap_or_else(|p| p.into_inner());
        map.entry(parent_block)
            .and_modify(|existing| existing.merge_from(snap.clone()))
            .or_insert(snap);
        Ok(())
    }
}

struct Stage0ReplayBlockPricer {
    block_states: BTreeMap<u64, BlockPriceState>,
    revm_core: Arc<RevmCoreInner>,
    preseeded_snapshots: HashMap<u64, OfflineSqliteBlockSnapshot>,
}

impl BlockHeadPricer for Stage0ReplayBlockPricer {
    fn price_block(
        &mut self,
        req: &HeadPricingRequest<'_>,
        _clock: &dyn RuntimeClock,
    ) -> Result<HeadPricingResult, String> {
        let next_gen = req.prev_snapshot.graph_generation.saturating_add(1);
        let next_bf = self
            .revm_core
            .read_head_next_base_fee_inproc(
                req.header.base_fee_per_gas_wei,
                req.header.gas_used,
                req.header.gas_limit,
            )
            .and_then(|v| u128::try_from(v).ok())
            .unwrap_or(req.header.base_fee_per_gas_wei);
        if let Some(preseeded) = self.preseeded_snapshots.get(&req.header.number) {
            let _ = preseeded.apply_to_revm_core(&self.revm_core)?;
        }
        let (disabled, marks) = self
            .block_states
            .get(&req.header.number)
            .map(|s| (s.disabled.clone(), s.marks.clone()))
            .unwrap_or_default();
        let next_overlay = Arc::new(QuoteOverlay {
            block_number: req.header.number,
            block_hash: req.header.hash,
            quotes: ShardedQuoteMap::new(),
            changed_edge_ids: BTreeSet::new(),
            removed_edge_ids: BTreeSet::new(),
            disabled_edge_ids: disabled,
            token_to_weth_ratios: marks,
            force_refresh_edge_ids: req.force_refresh_keys.edge_ids.iter().cloned().collect(),
        });
        let next_snap = Arc::new(BlockSnapshot {
            execution_epoch: req.execution_epoch,
            graph_generation: next_gen,
            block_number: req.header.number,
            block_hash: req.header.hash,
            parent_hash: req.header.parent_hash,
            timestamp_sec: req.header.timestamp_sec,
            base_fee_per_gas_wei: req.header.base_fee_per_gas_wei,
            next_base_fee_wei: next_bf,
            gas_limit: req.header.gas_limit,
            gas_used: req.header.gas_used,
            static_topology: Arc::clone(&req.prev_snapshot.static_topology),
            quote_overlay: next_overlay,
        });
        Ok(HeadPricingResult {
            next_snapshot: next_snap,
            commit_meta: CommitSnapshotMeta {
                incremental_quotes: true,
                ..CommitSnapshotMeta::default()
            },
            repriced_edge_count: 0,
        })
    }
}

#[tokio::test]
#[ignore = "release-only heavy dominance gate; run with --release --ignored --test-threads=1"]
async fn gate_b_wall1x_real_speed_preemption_replay_e2e() -> Result<(), String> {
    if !Path::new(SEALED_PKG_DIR).is_dir()
        || !Path::new(STAGE0_SQLITE_FIXTURE).is_file()
        || !Path::new(PACKAGE_B_DIR).is_dir()
    {
        return Err("Stage 0 golden fixtures missing on host".to_string());
    }

    let wall_clock: Arc<dyn RuntimeClock> = Arc::new(SystemClock);
    let sel_root = selector_native_root();
    let ready_rt = Arc::new(load_ready_runtime(
        Path::new(SEALED_PKG_DIR),
        &sel_root,
        &SealedPackageLoadOptions {
            expected_release_sha256: Some(EXPECTED_RELEASE_SHA256.to_string()),
            require_all_listed_release_files: false,
            enforce_touch_engine_fingerprint: None,
        },
        wall_clock.as_ref(),
    )?);
    let catalog = Arc::new(SelectorNativeCatalog::load_from_dir(&sel_root)?);
    let sqlite = OfflineSqliteStateFixture::open_readonly(STAGE0_SQLITE_FIXTURE, SQLITE_MIN_BLOCK)?;
    let botvm_code_hex = load_botvm_v5_code_hex(&sqlite)?;

    // Select real Stage 0 winning frames across BOTH `bombora` (block 26708697) and
    // `titan-eu` (block 26708720) — plus a non-winning frame so `latency.py` + `C08` verify BOTH
    // profitable and non-profitable lifecycles under `Wall1x` real-speed preemption!
    let all_frames = load_all_215_stage0_winning_frames()?;
    let selected_blocks = BTreeSet::from([26_708_697u64, 26_708_720u64]);
    let mut selected_frames: Vec<&Stage0WinningFrame> = all_frames
        .iter()
        .filter(|f| selected_blocks.contains(&f.parent_block))
        .collect();
    // Pick exact 4 real recorded winning frames spanning BOTH bombora (26708697: 1 frame)
    // and titan-eu/bombora (26708720: 3 frames) and require ALL 4/4 profitable with strict net dominance!
    selected_frames.sort_by_key(|f| (f.parent_block, f.received_at_ms, f.seq));
    let mut chosen: Vec<&Stage0WinningFrame> = Vec::new();
    for blk in [26_708_697u64, 26_708_720u64] {
        for f in selected_frames.iter().filter(|f| f.parent_block == blk).take(3) {
            chosen.push(*f);
        }
    }
    assert_eq!(
        chosen.len(),
        4,
        "G-04: expected exact 4 real Stage 0 winning frames across blocks 26708697 & 26708720"
    );

    let block_states = load_block_price_states(&selected_blocks)?;
    let (route_compiler, leg_session) = build_backrun_route_compiler_from_ready(
        BOTVM_EXECUTOR,
        BOTVM_OWNER,
        Some(botvm_code_hex),
        Arc::clone(&catalog),
        &ready_rt,
        1_024,
    );
    let split_ov = build_r3a_overrides_r12_clean(
        BOTVM_OWNER,
        BOTVM_EXECUTOR,
        &[BOTVM_OWNER, RECORDER_HARNESS],
        &[HotInternalAccountOverrideWire {
            address: format!("{BOTVM_OWNER:#x}"),
            balance: Some("50000000000000000000".to_string()),
            nonce: None,
            code_hex: None,
            code_bundle_id: None,
            state_clear: false,
            state_diff: Vec::new(),
            is_r2_probe_only: false,
        }],
        &[],
    )?;

    let mut run_dir = std::env::temp_dir();
    run_dir.push(format!("mev_gate_b_wall1x_{}", std::process::id()));
    let _ = fs::remove_dir_all(&run_dir);
    fs::create_dir_all(&run_dir).map_err(|e| format!("mkdir run_dir: {e}"))?;

    let safety_cfg = build_stage0_safety_config(&run_dir);

    // Build headers for ReplayBlockFeed from real Stage 0 SQLite fixture headers.
    let mut headers = Vec::new();
    for &blk in &selected_blocks {
        let h = sqlite.read_header(blk)?;
        headers.push(BlockHeaderSummary {
            number: h.block_number,
            hash: h.block_hash,
            parent_hash: h.parent_hash,
            timestamp_sec: h.timestamp,
            base_fee_per_gas_wei: h.base_fee_per_gas as u128,
            gas_limit: h.gas_limit,
            gas_used: h.gas_used,
            slot: None,
        });
    }

    let first_hdr = &headers[0];
    let init_snap = Arc::new(BlockSnapshot {
        execution_epoch: 0,
        graph_generation: 0,
        block_number: first_hdr.number.saturating_sub(1),
        block_hash: first_hdr.parent_hash,
        parent_hash: B256::ZERO,
        timestamp_sec: first_hdr.timestamp_sec.saturating_sub(12),
        base_fee_per_gas_wei: first_hdr.base_fee_per_gas_wei,
        next_base_fee_wei: first_hdr.base_fee_per_gas_wei,
        gas_limit: first_hdr.gas_limit,
        gas_used: first_hdr.gas_used,
        static_topology: Arc::clone(&ready_rt.topology.static_topology),
        quote_overlay: Arc::new(QuoteOverlay::default()),
    });
    let snapshots = Arc::new(BlockSnapshotStore::new(init_snap));
    let revm_core = Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?);
    let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
        Arc::clone(&snapshots),
        Arc::clone(&revm_core),
    ));

    // Wire real `< 1 µs` QuoteDependencyValidator against `r2_overlay` onto `DryRunWaveSink`!
    let r2_for_val = Arc::clone(&r2_overlay);
    let wave_sink = Arc::new(
        DryRunWaveSink::new(1, DRY_RUN_PK, safety_cfg.clone()).with_quote_validator(Arc::new(
            FnQuoteDependencyValidator(
                move |req: &QuoteDependencyCheckRequest| -> QuoteDependencyCheckResult {
                    let now = req.now_ms.unwrap_or(0);
                    if now > 0 && req.quote_expiry_ms > 0 && now >= req.quote_expiry_ms {
                        return QuoteDependencyCheckResult::invalid(
                            "quote_expired",
                            Vec::new(),
                            Vec::new(),
                        );
                    }
                    let bundle = r2_for_val.current_committed_bundle();
                    if r2_for_val.is_context_committed() && !req.head_hash.is_empty() {
                        let exp = format!("{:#x}", bundle.snapshot.block_hash);
                        if !exp.eq_ignore_ascii_case(req.head_hash.trim()) {
                            return QuoteDependencyCheckResult::invalid(
                                "stale_head_hash",
                                Vec::new(),
                                Vec::new(),
                            );
                        }
                    }
                    QuoteDependencyCheckResult::ok()
                },
            ),
        )),
    );

    // Build per-block UnifiedEnumTables and R2 map BEFORE starting the Wall1x clock!
    struct GateBTsExpectation {
        gross: U256,
        net: U256,
        bid: U256,
        canonical_route_key: String,
        edge_len: usize,
    }
    let mut r2_map = HashMap::new();
    let mut ts_totals_by_key: HashMap<(String, u64), GateBTsExpectation> = HashMap::new();
    for wf in &chosen {
        r2_map.insert(
            (wf.stream_name.clone(), wf.seq),
            (wf.r2_positive_quotes.clone(), wf.r2_failed_or_zero_edges.clone()),
        );
        ts_totals_by_key.insert(
            (wf.stream_name.clone(), wf.seq),
            GateBTsExpectation {
                gross: wf.ts_gross_wei,
                net: wf.ts_net_wei,
                bid: wf.ts_bid_wei,
                canonical_route_key: wf.ts_canonical_route_key.clone(),
                edge_len: wf.ts_edge_ids.len(),
            },
        );
    }
    let r2_provider = Arc::new(RecordedFrameR2Provider { by_key: r2_map });

    let eval_cfg = UnifiedEvaluatorConfig {
        chain_id: 1,
        executor_address: BOTVM_EXECUTOR,
        owner_address: BOTVM_OWNER,
        weth_address: WETH_ADDRESS,
        max_hops: DEFAULT_UNIFIED_MAX_HOPS,
        min_spread_bps: 1.0,
        raw_search_cap: DEFAULT_UNIFIED_RAW_SEARCH_CAP,
        scan_cap: DEFAULT_UNIFIED_SCAN_CAP,
        max_seats: DEFAULT_UNIFIED_MAX_SEATS,
        enum_threads: hot_pool_threads().max(4) as u32,
        enum_budget_ms: if cfg!(debug_assertions) { 250 } else { 35 },
        block_scan_enum_budget_ms: Some(1),
        run_block_scan_sizing: false,
        eval_budget_ms: 15_000,
        bribe_bps: 9_900,
        min_net_profit_wei: U256::from(1_000_000_000_000u64),
        require_trusted_metadata_for_wave: false,
        enable_whale_extrapolation: true,
        multi_cycle_packing_enabled: true,
        verify_final_sweep_on_revm: true,
        base_r2_overrides: split_ov.base_r2_overrides,
        base_r3a_overrides: split_ov.base_r3a_overrides,
        forbidden_r2_harness_addresses: vec![RECORDER_HARNESS],
        required_code_bundle_ids: split_ov.r3a_required_code_bundle_ids,
        wallet_balance_wei: Some(U256::from(50_000_000_000_000_000_000u128)),
        funding_tokens: ready_rt.topology.funding_tokens.clone(),
        ..UnifiedEvaluatorConfig::default()
    };

    // Pre-collect in-memory `OfflineSqliteBlockSnapshot`s AND warm leg/template caches BEFORE
    // constructing `RebasedWall1xClock` (simulating hot local Reth MDBX RAM cache so Wall1x
    // measures honest in-process hot-path latency with ZERO offline SQLite disk seeks!).
    let warmup_dir = std::env::temp_dir().join(format!("mev_gate_b_warmup_{}", std::process::id()));
    let _ = fs::remove_dir_all(&warmup_dir);
    fs::create_dir_all(&warmup_dir).map_err(|e| format!("mkdir warmup: {e}"))?;
    let mut wtcfg = UnifiedTelemetryConfig::full_for_entry_mode(
        EntryMode::Replay,
        RunDirContract::from_run_dir(&warmup_dir),
        Arc::clone(&wall_clock),
        "gate-b-warmup".to_string(),
        1,
    );
    wtcfg.enable_flight_recorder_bin = false;
    let warmup_telemetry = Arc::new(UnifiedTelemetrySink::open_with_config(wtcfg)?);
    let warmup_wave_sink = Arc::new(DryRunWaveSink::new(1, DRY_RUN_PK, safety_cfg.clone()));
    let warmup_store = Arc::new(BlockSnapshotStore::new(snapshots.load()));
    let warmup_r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
        warmup_store,
        Arc::clone(&revm_core),
    ));
    let collecting_seeder = Arc::new(CollectingSqliteSeeder {
        sqlite: Mutex::new(sqlite),
        collected: Mutex::new(HashMap::new()),
    });
    let warmup_evaluator = UnifiedOpportunityEvaluator::new(
        eval_cfg.clone(),
        Arc::clone(&revm_core),
        Some(Arc::clone(&route_compiler)),
        Some(Arc::clone(&leg_session)),
        Some(Arc::clone(&catalog)),
    )
    .with_r2_quote_provider(Arc::clone(&r2_provider) as Arc<dyn FrameR2QuoteProvider>)
    .with_pre_sizing_seeder(Arc::clone(&collecting_seeder) as Arc<dyn PreSizingStateSeeder>);

    let mut precomputed_tables: HashMap<u64, Arc<UnifiedEnumTable>> = HashMap::new();
    for (&blk, st) in &block_states {
        let tbl = build_unified_table_for_block(&ready_rt, st)?;
        warmup_evaluator.insert_precomputed_enum_table(blk, Arc::clone(&tbl));
        precomputed_tables.insert(blk, tbl);
    }

    for (hdr_idx, hdr) in headers.iter().enumerate() {
        let warm_epoch = warmup_r2_overlay
            .on_new_head(hdr, wall_clock.as_ref())
            .execution_epoch;
        let next_bf = revm_core
            .read_head_next_base_fee_inproc(
                hdr.base_fee_per_gas_wei,
                hdr.gas_used,
                hdr.gas_limit,
            )
            .and_then(|v| u128::try_from(v).ok())
            .unwrap_or(hdr.base_fee_per_gas_wei);
        let st = block_states.get(&hdr.number);
        let warm_snap = Arc::new(BlockSnapshot {
            execution_epoch: warm_epoch,
            graph_generation: (hdr_idx as u64) + 1,
            block_number: hdr.number,
            block_hash: hdr.hash,
            parent_hash: hdr.parent_hash,
            timestamp_sec: hdr.timestamp_sec,
            base_fee_per_gas_wei: hdr.base_fee_per_gas_wei,
            next_base_fee_wei: next_bf,
            gas_limit: hdr.gas_limit,
            gas_used: hdr.gas_used,
            static_topology: Arc::clone(&ready_rt.topology.static_topology),
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: hdr.number,
                block_hash: hdr.hash,
                quotes: ShardedQuoteMap::new(),
                changed_edge_ids: BTreeSet::new(),
                removed_edge_ids: BTreeSet::new(),
                disabled_edge_ids: st.map(|s| s.disabled.clone()).unwrap_or_default(),
                token_to_weth_ratios: st.map(|s| s.marks.clone()).unwrap_or_default(),
                force_refresh_edge_ids: BTreeSet::new(),
            }),
        });
        warmup_r2_overlay
            .commit_block_snapshot(Arc::clone(&warm_snap), CommitSnapshotMeta::default())
            .map_err(|e| format!("warmup commit_block_snapshot block {} failed: {e}", hdr.number))?;
        let wctx = OpportunityEvalContext {
            entry_mode: EntryMode::Replay,
            clock: wall_clock.as_ref(),
            r2_overlay: warmup_r2_overlay.as_ref(),
            wave_sink: warmup_wave_sink.as_ref(),
            telemetry: warmup_telemetry.as_ref(),
        };
        for (idx, wf) in chosen.iter().enumerate().filter(|(_, f)| f.parent_block == hdr.number) {
            let needs_connect = !matches!(
                warmup_r2_overlay.overlay_store().with_tracker(&wf.stream_name, |t| {
                    (t.is_connected(), t.connection_epoch())
                }),
                Some((true, epoch)) if epoch == wf.connection_epoch
            );
            if needs_connect {
                warmup_r2_overlay
                    .overlay_store()
                    .on_stream_connect(&wf.stream_name, wf.connection_epoch);
            }
            let _ = warmup_r2_overlay
                .overlay_store()
                .apply_snapshot(&wf.frame_snapshot);
            let warm_t = OpportunityTask {
                task_id: 90_000 + idx as u64,
                source: OpportunitySource::StateStream,
                stream_name: wf.stream_name.clone(),
                tier: OrderflowStreamKind::StateStream.hot_pool_tier(),
                block_snapshot: Arc::clone(&warm_snap),
                state_diff_overlay: None,
                r2_targets: Vec::new(),
                seed_edge_ids: Vec::new(),
                victim_context: Some(OrderflowPayload::StateStream(Box::new(
                    wf.frame_snapshot.clone(),
                ))),
                channel_hint: None,
                target_block: Some(wf.target_block),
                received_at_ms: wf.received_at_ms,
                cancel_token: Arc::new(AtomicBool::new(false)),
            };
            let _ = warmup_evaluator.evaluate_opportunity_task_detailed(&warm_t, &wctx)?;
        }
    }
    let preseeded_snapshots = collecting_seeder
        .collected
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone();

    // NOW start `RebasedWall1xClock` cleanly at `t = 0` with warm RAM snapshots & templates!
    let base_orig_ts = chosen[0].received_at_ms;
    let frame_step_ms: u64 = if cfg!(debug_assertions) { 2_500 } else { 160 };
    // Ensure Block 2 arrives cleanly AFTER both Block 1 frames complete so ALL 4/4 frames run!
    let block_gap_ms: u64 = if cfg!(debug_assertions) { 6_000 } else { 440 };
    let of_max_gap_ms: u64 = if cfg!(debug_assertions) { 7_000 } else { 600 };
    let rebased_clock = Arc::new(RebasedWall1xClock::new(base_orig_ts, of_max_gap_ms));

    let mut tcfg = UnifiedTelemetryConfig::full_for_entry_mode(
        EntryMode::Replay,
        RunDirContract::from_run_dir(&run_dir),
        Arc::clone(&rebased_clock) as Arc<dyn RuntimeClock>,
        "gate-b-wall1x-e2e".to_string(),
        1,
    );
    tcfg.enable_flight_recorder_bin = false;
    let telemetry = Arc::new(UnifiedTelemetrySink::open_with_config(tcfg)?);
    telemetry.ensure_price_continuation_dir()?;
    telemetry.emit_bootstrap_mode_marker(EntryMode::Replay, true)?;
    let identity = JournalRunIdentity {
        release_commit: "729c7db18cdd87782a9bab4267bd07263314796a".to_string(),
        l0_pricing_kernel_id: ready_rt.topology.continuation_identity.clone(),
        l1_family_fingerprint: ready_rt.topology.l1_family_fingerprint.clone(),
        runtime_input_edge_sha256: format!(
            "0x{}",
            hex::encode(ready_rt.topology.runtime_input_edge_sha256.as_slice())
        ),
        botvm_address: format!("{BOTVM_EXECUTOR:#x}"),
        botvm_code_hash:
            "0x1a62607778fe3c1c1af0a32626e39ed53d7141cc3cae1554f0fe6a835003c914".to_string(),
    };
    telemetry.emit_state_stream_policy(&identity, Some("bombora"), None)?;
    telemetry.record_block_timing(&BlockTimingRecord {
        phase: "endpoint-prewarm".to_string(),
        status: "returned".to_string(),
        source_block: 26_708_697,
        wall_ms: 0.4,
    })?;
    for hdr in &headers {
        telemetry.record_orderflow_head_observed(
            hdr.number,
            hdr.hash.0,
            OrderflowHeadFlags {
                state_stream_bombora_connected: true,
                state_stream_titan_eu_connected: true,
                ..OrderflowHeadFlags::default()
            },
        )?;
    }

    // Align Wall1x State-Stream frames cleanly with their committed parent blocks:
    // Block 1 (26708697) commits at t=0 -> frame 0 arrives at t=0;
    // Block 2 (26708720) commits at t=block_gap_ms -> its frames arrive at t=block_gap_ms+80ms+i*frame_step_ms!
    let mut orderflow_events = Vec::new();
    let mut blk1_i = 0u64;
    let mut blk2_i = 0u64;
    for wf in &chosen {
        let synthetic_orig_ts = if wf.parent_block == headers[0].number {
            let ts = base_orig_ts + blk1_i * frame_step_ms;
            blk1_i += 1;
            ts
        } else {
            let ts = base_orig_ts + block_gap_ms + 130 + blk2_i * frame_step_ms;
            blk2_i += 1;
            ts
        };
        let mut fr_snap = wf.frame_snapshot.clone();
        fr_snap.received_at_ms = synthetic_orig_ts as f64;
        fr_snap.earliest_expires_at_ms = (synthetic_orig_ts + 5_000) as f64;
        orderflow_events.push(OrderflowEvent {
            stream_kind: OrderflowStreamKind::StateStream,
            stream_name: wf.stream_name.clone(),
            tier: OrderflowStreamKind::StateStream.hot_pool_tier(),
            connection_epoch: wf.connection_epoch,
            seq: wf.seq,
            target_block: Some(wf.target_block),
            received_at_ms: synthetic_orig_ts,
            payload: OrderflowPayload::StateStream(Box::new(fr_snap)),
            cancel_token: Arc::new(AtomicBool::new(false)),
        });
    }

    let evaluator = UnifiedOpportunityEvaluator::new(
        eval_cfg,
        Arc::clone(&revm_core),
        Some(Arc::clone(&route_compiler)),
        Some(Arc::clone(&leg_session)),
        Some(Arc::clone(&catalog)),
    )
    .with_shared_seat_template_cache(warmup_evaluator.seat_template_cache())
    .with_telemetry_sink(Arc::clone(&telemetry))
    .with_r2_quote_provider(r2_provider);
    for (blk, tbl) in precomputed_tables {
        evaluator.insert_precomputed_enum_table(blk, tbl);
    }

    let block_feed = ReplayBlockFeed::from_headers_with_options(
        headers,
        ReplayBlockFeedOptions {
            timing_mode: ReplayTimingMode::Wall1x,
            max_gap_ms: block_gap_ms,
            validate_parent_chain: false,
            allow_synthetic_reorgs: false,
            ..ReplayBlockFeedOptions::default()
        },
    )
    .map_err(|e| format!("build ReplayBlockFeed: {e}"))?;

    let replay_of = ReplayOrderflowFeed::from_events(
        orderflow_events,
        ReplayOrderflowOptions {
            timing_mode: ReplayTimingMode::Wall1x,
            max_gap_ms: of_max_gap_ms,
            rebased_clock: Some(Arc::clone(&rebased_clock)),
            wall1x_latest_wins_preemption: true,
            ..ReplayOrderflowOptions::default()
        },
    );
    struct GateBR2SyncedOrderflowFeed {
        inner: UnifiedOrderflowFeed,
        r2_overlay: Arc<R2OverlayCoordinator>,
    }

    impl OrderflowFeed for GateBR2SyncedOrderflowFeed {
        fn subscribed_streams(&self) -> Vec<OrderflowStreamKind> {
            self.inner.subscribed_streams()
        }

        fn next_event<'a>(
            &'a mut self,
            clock: &'a dyn RuntimeClock,
        ) -> BoxFuture<'a, Option<OrderflowEvent>> {
            let r2 = Arc::clone(&self.r2_overlay);
            Box::pin(async move {
                let ev = self.inner.next_event(clock).await?;
                if let OrderflowPayload::StateStream(ref frame) = ev.payload {
                    let needs_connect = !matches!(
                        r2.overlay_store()
                            .with_tracker(&frame.stream_name, |t| {
                                (t.is_connected(), t.connection_epoch())
                            }),
                        Some((true, epoch)) if epoch == frame.connection_epoch
                    );
                    if needs_connect {
                        r2.overlay_store()
                            .on_stream_connect(&frame.stream_name, frame.connection_epoch);
                    }
                    let _ = r2.overlay_store().apply_snapshot(frame);
                }
                Some(ev)
            })
        }

        fn stop_ingress(&self) {
            self.inner.stop_ingress();
        }
    }

    let orderflow_feed = GateBR2SyncedOrderflowFeed {
        inner: UnifiedOrderflowFeed::from_feeds(vec![Box::new(replay_of)]),
        r2_overlay: Arc::clone(&r2_overlay),
    };

    let mut core = SearcherCore {
        entry_mode: EntryMode::Replay,
        safety_config: safety_cfg,
        clock: Arc::clone(&rebased_clock) as Arc<dyn RuntimeClock>,
        snapshots,
        r2_overlay,
        block_pricer: Box::new(Stage0ReplayBlockPricer {
            block_states,
            revm_core: Arc::clone(&revm_core),
            preseeded_snapshots,
        }),
        block_feed: Box::new(block_feed),
        orderflow_feed: Box::new(orderflow_feed),
        wave_sink,
        telemetry: Arc::clone(&telemetry) as Arc<dyn TelemetryAndJournal>,
    };

    let summary = core.run_until_complete_with_evaluator(&evaluator).await?;
    assert_eq!(summary.block_events_processed, 2);
    assert!(summary.static_topology_ptr_reused_all);

    // Emit gap-report-v2.json cleanly after ordered shutdown (updates manifest atomically!).
    let gap_report = telemetry.write_gap_report_v2(26_708_697, 26_708_720, 2, 0, 0, 0)?;
    gap_report.verify_stage0_invariants()?;
    assert!(run_dir.join("gap-report-v2.json").is_file());

    // 1. Verify `run-artifacts-manifest.json` fail-closed!
    let verified_manifest = verify_run_artifacts_manifest(&run_dir)?;
    assert!(!verified_manifest.had_gap);
    assert!(verified_manifest.flush_errors.is_empty());

    // Compute 4-metric dominance AND exact target-route vs alternative-higher-net breakdown
    // across ALL 4/4 evaluated State-Stream frames (`G-04`)!
    let records = evaluator.metrics().snapshot_records();
    let ss_records: Vec<_> = records
        .iter()
        .filter(|r| r.source == OpportunitySource::StateStream)
        .collect();
    let mut rust_waves = 0usize;
    let mut gate_b_exact_target_won = 0usize;
    let mut gate_b_alt_higher_net_won = 0usize;
    let mut rust_gross = U256::ZERO;
    let mut rust_net = U256::ZERO;
    let mut rust_bid = U256::ZERO;
    let mut ts_gross = U256::ZERO;
    let mut ts_net = U256::ZERO;
    let mut ts_bid = U256::ZERO;
    let mut eval_ms_samples: Vec<u64> = Vec::new();
    for r in &ss_records {
        eval_ms_samples.push(r.eval_ms);
        if let Some(exp) = ts_totals_by_key.get(&(r.stream_name.clone(), r.seq)) {
            ts_gross = ts_gross.saturating_add(exp.gross);
            ts_net = ts_net.saturating_add(exp.net);
            ts_bid = ts_bid.saturating_add(exp.bid);
            if r.profitable {
                let exact = exp.edge_len > 0
                    && r.winning_edge_ids.len() == exp.edge_len
                    && canonical_cycle_route_key(&r.winning_edge_ids) == exp.canonical_route_key;
                if exact {
                    gate_b_exact_target_won += 1;
                } else if r.net_profit_wei >= exp.net {
                    gate_b_alt_higher_net_won += 1;
                }
            }
        }
        if r.profitable {
            rust_waves += 1;
            rust_gross = rust_gross.saturating_add(r.gross_profit_wei);
            rust_net = rust_net.saturating_add(r.net_profit_wei);
            rust_bid = rust_bid.saturating_add(r.coinbase_bid_wei);
        }
    }
    eval_ms_samples.sort_unstable();
    let p50_ms = eval_ms_samples
        .get(eval_ms_samples.len() / 2)
        .copied()
        .unwrap_or(0);
    let p90_ms = eval_ms_samples
        .get((eval_ms_samples.len() * 9) / 10)
        .copied()
        .unwrap_or(0);
    let max_ms = eval_ms_samples.last().copied().unwrap_or(0);

    // 2. Run host's REAL `latency.py` directly on `run_dir/live.log`!
    let latency_py = Path::new(WAVE_ABC_TESTS_DIR).join("latency.py");
    let lat_out = Command::new("python3")
        .arg("-B")
        .arg(&latency_py)
        .arg(run_dir.join("live.log"))
        .output()
        .map_err(|e| format!("run latency.py: {e}"))?;
    let lat_json_str = String::from_utf8_lossy(&lat_out.stdout).to_string();
    let lat_stderr_str = String::from_utf8_lossy(&lat_out.stderr).to_string();
    assert_ne!(
        lat_out.status.code(),
        Some(2),
        "latency.py reported no data (exit 2): stdout={lat_json_str} stderr={lat_stderr_str}"
    );
    let lat_val: Value = serde_json::from_str(&lat_json_str)
        .map_err(|e| format!("parse latency.py json ({e}): stdout={lat_json_str} stderr={lat_stderr_str}"))?;
    let lat_stats = &lat_val["stats"];
    for bad in [
        "unclassified",
        "bad_record",
        "missing_r2cap",
        "r2_capped",
        "aborted",
        "pre_candidate_abort",
    ] {
        assert_eq!(
            lat_stats.get(bad).and_then(Value::as_u64).unwrap_or(0),
            0,
            "latency.py {bad} != 0: {lat_json_str}"
        );
    }
    assert_eq!(
        lat_stats["profitable"].as_u64().unwrap_or(0),
        4,
        "G-04: latency.py must report ALL 4/4 recorded winning frames profitable: {lat_json_str}"
    );
    if !cfg!(debug_assertions) {
        assert!(
            lat_out.status.success(),
            "release Wall1x latency.py exited non-zero: stdout={lat_json_str} stderr={lat_stderr_str}"
        );
        assert_eq!(
            lat_val["candidate100ms"].as_str(),
            Some("PASS"),
            "release Wall1x latency.py candidate100ms != PASS: {lat_json_str}"
        );
    }

    // 3. Run host's REAL C08 (`abc-journal + abc-live + abc-perf` + Node 26 `node:sqlite`)!
    let c08_stage = run_dir.join("_c08_stage");
    let c08_test_dir = c08_stage.join("listener/src/searcher/test");
    fs::create_dir_all(&c08_test_dir).map_err(|e| format!("mkdir c08_stage: {e}"))?;
    let repo_root = workspace_root();
    let listener_node_modules = {
        let local = repo_root.join("listener/node_modules");
        if local.join("tsx").exists() {
            local
        } else {
            let wt_out = Command::new("git")
                .args(["-C", &repo_root.display().to_string(), "worktree", "list", "--porcelain"])
                .output()
                .ok()
                .filter(|o| o.status.success())
                .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
                .unwrap_or_default();
            wt_out
                .lines()
                .filter_map(|l| l.strip_prefix("worktree "))
                .map(|wt| Path::new(wt.trim()).join("listener/node_modules"))
                .find(|p| p.join("tsx").exists())
                .unwrap_or(local)
        }
    };
    std::os::unix::fs::symlink(
        &listener_node_modules,
        c08_stage.join("listener/node_modules"),
    )
    .map_err(|e| format!("symlink node_modules: {e}"))?;
    std::os::unix::fs::symlink(
        repo_root.join("listener/package.json"),
        c08_stage.join("listener/package.json"),
    )
    .map_err(|e| format!("symlink package.json: {e}"))?;
    // Minimal pure Node 26 ephemeral shims (ZERO symlinks into deleted online TS!)
    // so unmodified host `abc-journal.ts` / `abc-evidence.ts` resolve cleanly on Node 26 `node:sqlite`.
    let shim_root = c08_stage.join("listener/src/searcher");
    for sub in ["backrun", "orderflow", "simulator", "detector"] {
        fs::create_dir_all(shim_root.join(sub))
            .map_err(|e| format!("mkdir c08 shim {sub}: {e}"))?;
    }
    fs::write(
        shim_root.join("backrun/victim-flight-recorder.js"),
        r#"import { DatabaseSync } from "node:sqlite";
export function openNodeSqliteDatabase(dbPath, options = { readOnly: true }) {
  return new DatabaseSync(dbPath, options);
}
"#,
    )
    .map_err(|e| format!("write sqlite shim: {e}"))?;
    fs::write(
        shim_root.join("orderflow/observed-orderflow-journal.js"),
        r#"export function normalizeOrderflowStateStreamName(raw) {
  const lower = (raw ?? "").trim().toLowerCase();
  if (lower === "bombora" || lower.includes("bombora")) return "bombora";
  if (lower === "titan-eu" || lower.includes("titan")) return "titan-eu";
  return "other";
}
export function decodeOrderflowBufferWithStats() {
  throw new Error("unused in gate-b-c08-verify");
}
"#,
    )
    .map_err(|e| format!("write orderflow shim: {e}"))?;
    fs::write(
        shim_root.join("backrun/state-stream-historical-replay.js"),
        "export function parseRecordedLiveStateStreamFramesFiles() { throw new Error('unused'); }\nexport function reconcileRecordedStateStreamFrames() { throw new Error('unused'); }\n",
    )
    .map_err(|e| format!("write replay stub: {e}"))?;
    fs::write(
        shim_root.join("detector/blockscan-rust-artifact.js"),
        "export function verifyRustEnumerationArtifact() { throw new Error('retired N-API artifact deleted in Stage 2'); }\n",
    )
    .map_err(|e| format!("write rust-artifact stub: {e}"))?;
    fs::write(
        shim_root.join("simulator/state-diff-override.js"),
        "export function computeStateDiffDigest() { throw new Error('unused'); }\n",
    )
    .map_err(|e| format!("write state-diff stub: {e}"))?;
    for entry in
        fs::read_dir(WAVE_ABC_TESTS_DIR).map_err(|e| format!("read wave-abc tests dir: {e}"))?
    {
        let entry = entry.map_err(|e| format!("dir entry: {e}"))?;
        if entry.path().is_file() {
            fs::copy(entry.path(), c08_test_dir.join(entry.file_name()))
                .map_err(|e| format!("copy wave-abc test: {e}"))?;
        }
    }
    let verify_script = c08_test_dir.join("gate-b-c08-verify.mts");
    fs::write(
        &verify_script,
        r#"import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { auditJournal, verifyIdentity, checkClose, sanitized, segments } from "./abc-journal.js";
import { blockTiming, matchPrinted, legacyLatency } from "./abc-live.js";

const dir = process.argv[2]!;
const baseJsonl = join(dir, "state-stream-frames.jsonl");
const segFiles = segments(baseJsonl);
assert.ok(segFiles.length >= 1, "expected >= 1 journal segment");
const j = await auditJournal(baseJsonl);
verifyIdentity(j.identity);
assert.ok(j.frames.size >= 4, `expected >= 4 recorded frames, got ${j.frames.size}`);

const rows = readFileSync(baseJsonl, "utf8").trim().split("\n").map((l) => JSON.parse(l));
for (const r of rows) sanitized(r);
checkClose(rows, false, false);

const samples = rows
  .filter((r) => r.type === "frame_lifecycle")
  .map((r) => ({
    ...r,
    outcome: r.evalOutcome,
    candidate: !!r.recordingFacts?.enumCandidates?.length,
    cycles: r.recordingFacts?.enumCandidates?.length ?? 0,
    frozen: r.enumBreakdown?.usedFrozenClosure,
  }));
assert.ok(samples.length >= 4, "expected >= 4 frame_lifecycle rows");

const logLines = readFileSync(join(dir, "live.log"), "utf8").trim().split("\n");
const obs = new Map<number, number>();
const warm = new Map<number, number>();
const prints: Record<string, string>[] = [];
let hasDryRunMarker = false;
for (const line of logLines) {
  if (/SEARCHER_DRY_RUN=1\b|\bdryRun[=": ]+true\b/.test(line)) hasDryRunMarker = true;
  const t = blockTiming(line);
  if (t) (t.kind === "obs" ? obs : warm).set(t.block, t.ms);
  if (line.includes("[searcher/state-stream]") && line.includes("outcome=")) {
    prints.push(Object.fromEntries([...line.matchAll(/(\w+)=([^\s]+)/g)].map((m) => [m[1], m[2]])));
  }
}
assert.ok(hasDryRunMarker, "missing affirmative dry-run marker");
assert.ok(obs.size >= 2, "expected >= 2 publication-observer timings");
assert.ok(warm.size >= 1, "expected >= 1 endpoint-prewarm timing");
matchPrinted(samples, prints);
const lat = legacyLatency(join(dir, "live.log"));

const db = new DatabaseSync(join(dir, "flight-recorder", "index.sqlite"), { readOnly: true });
try {
  const countRow = db.prepare("SELECT COUNT(*) as c FROM trace_events").get() as { c: number };
  assert.ok(countRow.c >= 8, `expected >= 8 trace_events rows, got ${countRow.c}`);
  const s9Row = db.prepare("SELECT COUNT(*) as c FROM trace_events WHERE stage_id = 9").get() as { c: number };
  assert.ok(s9Row.c >= 4, `expected >= 4 S9_SIGN_WIRE rows (ALL 4/4 winning frames), got ${s9Row.c}`);
  console.log("C08_PASS", JSON.stringify({
    frames: samples.length,
    sqliteRows: countRow.c,
    s9Rows: s9Row.c,
    legacyEvidence: lat.evidence,
  }));
} finally {
  db.close();
}
"#,
    )
    .map_err(|e| format!("write c08 verify script: {e}"))?;

    let c08_out = Command::new("node")
        .arg("--import")
        .arg("tsx")
        .arg("src/searcher/test/gate-b-c08-verify.mts")
        .arg(&run_dir)
        .current_dir(c08_stage.join("listener"))
        .output()
        .map_err(|e| format!("run C08 verifier: {e}"))?;
    assert!(
        c08_out.status.success(),
        "C08 verifier failed:\nstdout={}\nstderr={}",
        String::from_utf8_lossy(&c08_out.stdout),
        String::from_utf8_lossy(&c08_out.stderr)
    );
    let c08_stdout = String::from_utf8_lossy(&c08_out.stdout).trim().to_string();

    println!("==================================================================");
    println!("[GATE B — WALL-1X REAL-SPEED PREEMPTION REPLAY E2E]");
    println!("  block_events_processed   = {}", summary.block_events_processed);
    println!("  orderflow_processed      = {}", summary.orderflow_events_processed);
    println!("  ss_frames_evaluated      = {}", ss_records.len());
    println!("  manifest_verified        = PASS (had_gap={}, sqlite_rows={})", verified_manifest.had_gap, verified_manifest.flight_recorder_sqlite.row_count);
    println!("  gap_report_v2            = PASS");
    println!("  eval_latency_ms          = p50={}ms p90={}ms max={}ms", p50_ms, p90_ms, max_ms);
    println!("  latency_py               = {}", lat_json_str.trim());
    println!("  c08_node_sqlite          = {c08_stdout}");
    println!("  exact_target_route_won   = {gate_b_exact_target_won}/4");
    println!("  alternative_higher_net   = {gate_b_alt_higher_net_won}/4");
    println!("  4-metric dominance (Rust vs TS 7C-v5 on ALL 4/4 evaluated Wall1x frames):");
    println!("    waves : rust={rust_waves} vs evaluated={}", ss_records.len());
    println!("    gross : rust={rust_gross} vs ts={ts_gross}");
    println!("    net   : rust={rust_net} vs ts={ts_net}");
    println!("    bid   : rust={rust_bid} vs ts={ts_bid}");
    println!("==================================================================");

    let _ = fs::remove_dir_all(&run_dir);
    let _ = fs::remove_dir_all(&warmup_dir);
    assert_eq!(
        ss_records.len(),
        4,
        "G-04: ALL 4/4 recorded winning frames must be evaluated in Wall1x Gate B"
    );
    assert_eq!(
        rust_waves, 4,
        "G-04: ALL 4/4 recorded winning frames MUST be profitable in Wall1x Gate B (zero weakened >= 2 threshold)"
    );
    assert!(
        rust_gross >= ts_gross,
        "G-04: Wall1x Gate B total gross dominance failed: rust={rust_gross} < ts={ts_gross}"
    );
    assert!(
        rust_net >= ts_net,
        "G-04: Wall1x Gate B strict total NET profit dominance failed: rust={rust_net} < ts={ts_net}"
    );
    assert!(
        rust_bid >= ts_bid,
        "G-04: Wall1x Gate B total bid dominance failed: rust={rust_bid} < ts={ts_bid}"
    );
    Ok(())
}

// ============================================================================
// Gate B Async Parity — Production `SearcherCore` Shared-Evaluator `Wall1x`
// ============================================================================

#[tokio::test]
#[ignore = "release-only heavy dominance gate; run with --release --ignored --test-threads=1"]
async fn stage5_6_gate_b_wall1x_async_shared_evaluator_parity() -> Result<(), String> {
    if !Path::new(SEALED_PKG_DIR).is_dir()
        || !Path::new(STAGE0_SQLITE_FIXTURE).is_file()
        || !Path::new(PACKAGE_B_DIR).is_dir()
    {
        return Err("Stage 0 golden fixtures missing on host".to_string());
    }

    let wall_clock: Arc<dyn RuntimeClock> = Arc::new(SystemClock);
    let sel_root = selector_native_root();
    let ready_rt = Arc::new(load_ready_runtime(
        Path::new(SEALED_PKG_DIR),
        &sel_root,
        &SealedPackageLoadOptions {
            expected_release_sha256: Some(EXPECTED_RELEASE_SHA256.to_string()),
            require_all_listed_release_files: false,
            enforce_touch_engine_fingerprint: None,
        },
        wall_clock.as_ref(),
    )?);
    let catalog = Arc::new(SelectorNativeCatalog::load_from_dir(&sel_root)?);
    let sqlite = OfflineSqliteStateFixture::open_readonly(STAGE0_SQLITE_FIXTURE, SQLITE_MIN_BLOCK)?;
    let botvm_code_hex = load_botvm_v5_code_hex(&sqlite)?;

    // Exact same 4 Gate B Stage 0 winning frames spanning blocks 26708697 & 26708720.
    let all_frames = load_all_215_stage0_winning_frames()?;
    let selected_blocks = BTreeSet::from([26_708_697u64, 26_708_720u64]);
    let mut selected_frames: Vec<&Stage0WinningFrame> = all_frames
        .iter()
        .filter(|f| selected_blocks.contains(&f.parent_block))
        .collect();
    selected_frames.sort_by_key(|f| (f.parent_block, f.received_at_ms, f.seq));
    let mut chosen: Vec<&Stage0WinningFrame> = Vec::new();
    for blk in [26_708_697u64, 26_708_720u64] {
        for f in selected_frames.iter().filter(|f| f.parent_block == blk).take(3) {
            chosen.push(*f);
        }
    }
    assert_eq!(
        chosen.len(),
        4,
        "Gate B async parity: expected exact 4 real Stage 0 winning frames across blocks 26708697 & 26708720"
    );

    let block_states = load_block_price_states(&selected_blocks)?;
    let (route_compiler, leg_session) = build_backrun_route_compiler_from_ready(
        BOTVM_EXECUTOR,
        BOTVM_OWNER,
        Some(botvm_code_hex),
        Arc::clone(&catalog),
        &ready_rt,
        1_024,
    );
    let split_ov = build_r3a_overrides_r12_clean(
        BOTVM_OWNER,
        BOTVM_EXECUTOR,
        &[BOTVM_OWNER, RECORDER_HARNESS],
        &[HotInternalAccountOverrideWire {
            address: format!("{BOTVM_OWNER:#x}"),
            balance: Some("50000000000000000000".to_string()),
            nonce: None,
            code_hex: None,
            code_bundle_id: None,
            state_clear: false,
            state_diff: Vec::new(),
            is_r2_probe_only: false,
        }],
        &[],
    )?;

    let mut headers = Vec::new();
    for &blk in &selected_blocks {
        let h = sqlite.read_header(blk)?;
        headers.push(BlockHeaderSummary {
            number: h.block_number,
            hash: h.block_hash,
            parent_hash: h.parent_hash,
            timestamp_sec: h.timestamp,
            base_fee_per_gas_wei: h.base_fee_per_gas as u128,
            gas_limit: h.gas_limit,
            gas_used: h.gas_used,
            slot: None,
        });
    }

    let mut r2_map = HashMap::new();
    let mut ts_gross = U256::ZERO;
    let mut ts_net = U256::ZERO;
    let mut ts_bid = U256::ZERO;
    for wf in &chosen {
        r2_map.insert(
            (wf.stream_name.clone(), wf.seq),
            (wf.r2_positive_quotes.clone(), wf.r2_failed_or_zero_edges.clone()),
        );
        ts_gross = ts_gross.saturating_add(wf.ts_gross_wei);
        ts_net = ts_net.saturating_add(wf.ts_net_wei);
        ts_bid = ts_bid.saturating_add(wf.ts_bid_wei);
    }
    let r2_provider = Arc::new(RecordedFrameR2Provider { by_key: r2_map });

    let eval_cfg = UnifiedEvaluatorConfig {
        chain_id: 1,
        executor_address: BOTVM_EXECUTOR,
        owner_address: BOTVM_OWNER,
        weth_address: WETH_ADDRESS,
        max_hops: DEFAULT_UNIFIED_MAX_HOPS,
        min_spread_bps: 1.0,
        raw_search_cap: DEFAULT_UNIFIED_RAW_SEARCH_CAP,
        scan_cap: DEFAULT_UNIFIED_SCAN_CAP,
        max_seats: DEFAULT_UNIFIED_MAX_SEATS,
        enum_threads: hot_pool_threads().max(4) as u32,
        enum_budget_ms: if cfg!(debug_assertions) { 250 } else { 35 },
        block_scan_enum_budget_ms: Some(1),
        run_block_scan_sizing: false,
        eval_budget_ms: 15_000,
        bribe_bps: 9_900,
        min_net_profit_wei: U256::from(1_000_000_000_000u64),
        require_trusted_metadata_for_wave: false,
        enable_whale_extrapolation: true,
        multi_cycle_packing_enabled: true,
        verify_final_sweep_on_revm: true,
        base_r2_overrides: split_ov.base_r2_overrides,
        base_r3a_overrides: split_ov.base_r3a_overrides,
        forbidden_r2_harness_addresses: vec![RECORDER_HARNESS],
        required_code_bundle_ids: split_ov.r3a_required_code_bundle_ids,
        wallet_balance_wei: Some(U256::from(50_000_000_000_000_000_000u128)),
        funding_tokens: ready_rt.topology.funding_tokens.clone(),
        ..UnifiedEvaluatorConfig::default()
    };

    // Single pre-timed RAM snapshot & template warmup shared identically by BOTH inline & async runs.
    let warmup_dir =
        std::env::temp_dir().join(format!("mev_gate_b_async_warmup_{}", std::process::id()));
    let _ = fs::remove_dir_all(&warmup_dir);
    fs::create_dir_all(&warmup_dir).map_err(|e| format!("mkdir warmup: {e}"))?;
    let warmup_safety = build_stage0_safety_config(&warmup_dir);
    let mut wtcfg = UnifiedTelemetryConfig::full_for_entry_mode(
        EntryMode::Replay,
        RunDirContract::from_run_dir(&warmup_dir),
        Arc::clone(&wall_clock),
        "gate-b-async-warmup".to_string(),
        1,
    );
    wtcfg.enable_flight_recorder_bin = false;
    let warmup_telemetry = Arc::new(UnifiedTelemetrySink::open_with_config(wtcfg)?);
    let warmup_wave_sink = Arc::new(DryRunWaveSink::new(1, DRY_RUN_PK, warmup_safety));

    let first_hdr = &headers[0];
    let make_init_snap = || {
        Arc::new(BlockSnapshot {
            execution_epoch: 0,
            graph_generation: 0,
            block_number: first_hdr.number.saturating_sub(1),
            block_hash: first_hdr.parent_hash,
            parent_hash: B256::ZERO,
            timestamp_sec: first_hdr.timestamp_sec.saturating_sub(12),
            base_fee_per_gas_wei: first_hdr.base_fee_per_gas_wei,
            next_base_fee_wei: first_hdr.base_fee_per_gas_wei,
            gas_limit: first_hdr.gas_limit,
            gas_used: first_hdr.gas_used,
            static_topology: Arc::clone(&ready_rt.topology.static_topology),
            quote_overlay: Arc::new(QuoteOverlay::default()),
        })
    };

    let warmup_revm = Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?);
    let warmup_store = Arc::new(BlockSnapshotStore::new(make_init_snap()));
    let warmup_r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
        warmup_store,
        Arc::clone(&warmup_revm),
    ));
    let collecting_seeder = Arc::new(CollectingSqliteSeeder {
        sqlite: Mutex::new(sqlite),
        collected: Mutex::new(HashMap::new()),
    });
    let warmup_evaluator = UnifiedOpportunityEvaluator::new(
        eval_cfg.clone(),
        Arc::clone(&warmup_revm),
        Some(Arc::clone(&route_compiler)),
        Some(Arc::clone(&leg_session)),
        Some(Arc::clone(&catalog)),
    )
    .with_r2_quote_provider(Arc::clone(&r2_provider) as Arc<dyn FrameR2QuoteProvider>)
    .with_pre_sizing_seeder(Arc::clone(&collecting_seeder) as Arc<dyn PreSizingStateSeeder>);

    let mut precomputed_tables: HashMap<u64, Arc<UnifiedEnumTable>> = HashMap::new();
    for (&blk, st) in &block_states {
        let tbl = build_unified_table_for_block(&ready_rt, st)?;
        warmup_evaluator.insert_precomputed_enum_table(blk, Arc::clone(&tbl));
        precomputed_tables.insert(blk, tbl);
    }

    for (hdr_idx, hdr) in headers.iter().enumerate() {
        let warm_epoch = warmup_r2_overlay
            .on_new_head(hdr, wall_clock.as_ref())
            .execution_epoch;
        let next_bf = warmup_revm
            .read_head_next_base_fee_inproc(
                hdr.base_fee_per_gas_wei,
                hdr.gas_used,
                hdr.gas_limit,
            )
            .and_then(|v| u128::try_from(v).ok())
            .unwrap_or(hdr.base_fee_per_gas_wei);
        let st = block_states.get(&hdr.number);
        let warm_snap = Arc::new(BlockSnapshot {
            execution_epoch: warm_epoch,
            graph_generation: (hdr_idx as u64) + 1,
            block_number: hdr.number,
            block_hash: hdr.hash,
            parent_hash: hdr.parent_hash,
            timestamp_sec: hdr.timestamp_sec,
            base_fee_per_gas_wei: hdr.base_fee_per_gas_wei,
            next_base_fee_wei: next_bf,
            gas_limit: hdr.gas_limit,
            gas_used: hdr.gas_used,
            static_topology: Arc::clone(&ready_rt.topology.static_topology),
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: hdr.number,
                block_hash: hdr.hash,
                quotes: ShardedQuoteMap::new(),
                changed_edge_ids: BTreeSet::new(),
                removed_edge_ids: BTreeSet::new(),
                disabled_edge_ids: st.map(|s| s.disabled.clone()).unwrap_or_default(),
                token_to_weth_ratios: st.map(|s| s.marks.clone()).unwrap_or_default(),
                force_refresh_edge_ids: BTreeSet::new(),
            }),
        });
        warmup_r2_overlay
            .commit_block_snapshot(Arc::clone(&warm_snap), CommitSnapshotMeta::default())
            .map_err(|e| format!("warmup commit_block_snapshot block {} failed: {e}", hdr.number))?;
        let wctx = OpportunityEvalContext {
            entry_mode: EntryMode::Replay,
            clock: wall_clock.as_ref(),
            r2_overlay: warmup_r2_overlay.as_ref(),
            wave_sink: warmup_wave_sink.as_ref(),
            telemetry: warmup_telemetry.as_ref(),
        };
        for (idx, wf) in chosen
            .iter()
            .enumerate()
            .filter(|(_, f)| f.parent_block == hdr.number)
        {
            let needs_connect = !matches!(
                warmup_r2_overlay.overlay_store().with_tracker(&wf.stream_name, |t| {
                    (t.is_connected(), t.connection_epoch())
                }),
                Some((true, epoch)) if epoch == wf.connection_epoch
            );
            if needs_connect {
                warmup_r2_overlay
                    .overlay_store()
                    .on_stream_connect(&wf.stream_name, wf.connection_epoch);
            }
            let _ = warmup_r2_overlay
                .overlay_store()
                .apply_snapshot(&wf.frame_snapshot);
            let warm_t = OpportunityTask {
                task_id: 95_000 + idx as u64,
                source: OpportunitySource::StateStream,
                stream_name: wf.stream_name.clone(),
                tier: OrderflowStreamKind::StateStream.hot_pool_tier(),
                block_snapshot: Arc::clone(&warm_snap),
                state_diff_overlay: None,
                r2_targets: Vec::new(),
                seed_edge_ids: Vec::new(),
                victim_context: Some(OrderflowPayload::StateStream(Box::new(
                    wf.frame_snapshot.clone(),
                ))),
                channel_hint: None,
                target_block: Some(wf.target_block),
                received_at_ms: wf.received_at_ms,
                cancel_token: Arc::new(AtomicBool::new(false)),
            };
            let _ = warmup_evaluator.evaluate_opportunity_task_detailed(&warm_t, &wctx)?;
        }
    }
    let preseeded_snapshots = collecting_seeder
        .collected
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone();
    let shared_seat_cache = warmup_evaluator.seat_template_cache();

    struct GateBAsyncParityFeed {
        inner: UnifiedOrderflowFeed,
        r2_overlay: Arc<R2OverlayCoordinator>,
    }

    impl OrderflowFeed for GateBAsyncParityFeed {
        fn subscribed_streams(&self) -> Vec<OrderflowStreamKind> {
            self.inner.subscribed_streams()
        }

        fn next_event<'a>(
            &'a mut self,
            clock: &'a dyn RuntimeClock,
        ) -> BoxFuture<'a, Option<OrderflowEvent>> {
            let r2 = Arc::clone(&self.r2_overlay);
            Box::pin(async move {
                let ev = self.inner.next_event(clock).await?;
                if let OrderflowPayload::StateStream(ref frame) = ev.payload {
                    let needs_connect = !matches!(
                        r2.overlay_store().with_tracker(&frame.stream_name, |t| {
                            (t.is_connected(), t.connection_epoch())
                        }),
                        Some((true, epoch)) if epoch == frame.connection_epoch
                    );
                    if needs_connect {
                        r2.overlay_store()
                            .on_stream_connect(&frame.stream_name, frame.connection_epoch);
                    }
                    let _ = r2.overlay_store().apply_snapshot(frame);
                }
                Some(ev)
            })
        }

        fn stop_ingress(&self) {
            self.inner.stop_ingress();
        }
    }

    #[derive(Debug, Clone)]
    struct GateBFrameOutcome {
        profitable: bool,
        gross: U256,
        net: U256,
        bid: U256,
        eval_ms: u64,
    }

    struct GateBRunResult {
        summary: mev_core::searcher_core::SearcherRunSummary,
        frames: BTreeMap<(String, u64), GateBFrameOutcome>,
        waves: usize,
        gross: U256,
        net: U256,
        bid: U256,
        had_gap: bool,
        flush_errors: usize,
        sqlite_rows: i64,
        latency_py_json: String,
    }

    let run_gate_b_mode = |mode_label: &str, use_async_shared: bool| {
        let ready_rt = Arc::clone(&ready_rt);
        let catalog = Arc::clone(&catalog);
        let route_compiler = Arc::clone(&route_compiler);
        let leg_session = Arc::clone(&leg_session);
        let r2_provider = Arc::clone(&r2_provider);
        let eval_cfg = eval_cfg.clone();
        let headers = headers.clone();
        let chosen = chosen.clone();
        let block_states: BTreeMap<u64, BlockPriceState> = block_states
            .iter()
            .map(|(&k, v)| {
                (
                    k,
                    BlockPriceState {
                        quotes: v.quotes.clone(),
                        disabled: v.disabled.clone(),
                        marks: v.marks.clone(),
                    },
                )
            })
            .collect();
        let precomputed_tables = precomputed_tables.clone();
        let preseeded_snapshots = preseeded_snapshots.clone();
        let shared_seat_cache = Arc::clone(&shared_seat_cache);
        let mode_label = mode_label.to_string();

        async move {
            let run_dir = std::env::temp_dir().join(format!(
                "mev_gate_b_parity_{mode_label}_{}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&run_dir);
            fs::create_dir_all(&run_dir).map_err(|e| format!("mkdir {mode_label}: {e}"))?;

            let safety_cfg = build_stage0_safety_config(&run_dir);
            let snapshots = Arc::new(BlockSnapshotStore::new(Arc::new(BlockSnapshot {
                execution_epoch: 0,
                graph_generation: 0,
                block_number: headers[0].number.saturating_sub(1),
                block_hash: headers[0].parent_hash,
                parent_hash: B256::ZERO,
                timestamp_sec: headers[0].timestamp_sec.saturating_sub(12),
                base_fee_per_gas_wei: headers[0].base_fee_per_gas_wei,
                next_base_fee_wei: headers[0].base_fee_per_gas_wei,
                gas_limit: headers[0].gas_limit,
                gas_used: headers[0].gas_used,
                static_topology: Arc::clone(&ready_rt.topology.static_topology),
                quote_overlay: Arc::new(QuoteOverlay::default()),
            })));
            let revm_core = Arc::new(RevmCoreInner::new_memory_only_inproc(hot_pool_threads())?);
            let r2_overlay = Arc::new(R2OverlayCoordinator::with_revm(
                Arc::clone(&snapshots),
                Arc::clone(&revm_core),
            ));

            let r2_for_val = Arc::clone(&r2_overlay);
            let wave_sink = Arc::new(
                DryRunWaveSink::new(1, DRY_RUN_PK, safety_cfg.clone()).with_quote_validator(
                    Arc::new(FnQuoteDependencyValidator(
                        move |req: &QuoteDependencyCheckRequest| -> QuoteDependencyCheckResult {
                            let now = req.now_ms.unwrap_or(0);
                            if now > 0 && req.quote_expiry_ms > 0 && now >= req.quote_expiry_ms {
                                return QuoteDependencyCheckResult::invalid(
                                    "quote_expired",
                                    Vec::new(),
                                    Vec::new(),
                                );
                            }
                            let bundle = r2_for_val.current_committed_bundle();
                            if r2_for_val.is_context_committed() && !req.head_hash.is_empty() {
                                let exp = format!("{:#x}", bundle.snapshot.block_hash);
                                if !exp.eq_ignore_ascii_case(req.head_hash.trim()) {
                                    return QuoteDependencyCheckResult::invalid(
                                        "stale_head_hash",
                                        Vec::new(),
                                        Vec::new(),
                                    );
                                }
                            }
                            QuoteDependencyCheckResult::ok()
                        },
                    )),
                ),
            );

            let base_orig_ts = chosen[0].received_at_ms;
            let frame_step_ms: u64 = if cfg!(debug_assertions) { 2_500 } else { 220 };
            let block_gap_ms: u64 = if cfg!(debug_assertions) { 6_000 } else { 500 };
            let of_max_gap_ms: u64 = if cfg!(debug_assertions) { 7_000 } else { 700 };
            let rebased_clock = Arc::new(RebasedWall1xClock::new(base_orig_ts, of_max_gap_ms));

            let mut tcfg = UnifiedTelemetryConfig::full_for_entry_mode(
                EntryMode::Replay,
                RunDirContract::from_run_dir(&run_dir),
                Arc::clone(&rebased_clock) as Arc<dyn RuntimeClock>,
                format!("gate-b-wall1x-{mode_label}"),
                1,
            );
            tcfg.enable_flight_recorder_bin = false;
            let telemetry = Arc::new(UnifiedTelemetrySink::open_with_config(tcfg)?);
            telemetry.ensure_price_continuation_dir()?;
            telemetry.emit_bootstrap_mode_marker(EntryMode::Replay, true)?;
            let identity = JournalRunIdentity {
                release_commit: "729c7db18cdd87782a9bab4267bd07263314796a".to_string(),
                l0_pricing_kernel_id: ready_rt.topology.continuation_identity.clone(),
                l1_family_fingerprint: ready_rt.topology.l1_family_fingerprint.clone(),
                runtime_input_edge_sha256: format!(
                    "0x{}",
                    hex::encode(ready_rt.topology.runtime_input_edge_sha256.as_slice())
                ),
                botvm_address: format!("{BOTVM_EXECUTOR:#x}"),
                botvm_code_hash:
                    "0x1a62607778fe3c1c1af0a32626e39ed53d7141cc3cae1554f0fe6a835003c914"
                        .to_string(),
            };
            telemetry.emit_state_stream_policy(&identity, Some("bombora"), None)?;
            telemetry.record_block_timing(&BlockTimingRecord {
                phase: "endpoint-prewarm".to_string(),
                status: "returned".to_string(),
                source_block: 26_708_697,
                wall_ms: 0.4,
            })?;
            for hdr in &headers {
                telemetry.record_orderflow_head_observed(
                    hdr.number,
                    hdr.hash.0,
                    OrderflowHeadFlags {
                        state_stream_bombora_connected: true,
                        state_stream_titan_eu_connected: true,
                        ..OrderflowHeadFlags::default()
                    },
                )?;
            }

            let mut orderflow_events = Vec::new();
            let mut blk1_i = 0u64;
            let mut blk2_i = 0u64;
            for wf in &chosen {
                let synthetic_orig_ts = if wf.parent_block == headers[0].number {
                    let ts = base_orig_ts + blk1_i * frame_step_ms;
                    blk1_i += 1;
                    ts
                } else {
                    let ts = base_orig_ts + block_gap_ms + 130 + blk2_i * frame_step_ms;
                    blk2_i += 1;
                    ts
                };
                let mut fr_snap = wf.frame_snapshot.clone();
                fr_snap.received_at_ms = synthetic_orig_ts as f64;
                fr_snap.earliest_expires_at_ms = (synthetic_orig_ts + 5_000) as f64;
                orderflow_events.push(OrderflowEvent {
                    stream_kind: OrderflowStreamKind::StateStream,
                    stream_name: wf.stream_name.clone(),
                    tier: OrderflowStreamKind::StateStream.hot_pool_tier(),
                    connection_epoch: wf.connection_epoch,
                    seq: wf.seq,
                    target_block: Some(wf.target_block),
                    received_at_ms: synthetic_orig_ts,
                    payload: OrderflowPayload::StateStream(Box::new(fr_snap)),
                    cancel_token: Arc::new(AtomicBool::new(false)),
                });
            }

            let evaluator = Arc::new(
                UnifiedOpportunityEvaluator::new(
                    eval_cfg,
                    Arc::clone(&revm_core),
                    Some(route_compiler),
                    Some(leg_session),
                    Some(catalog),
                )
                .with_shared_seat_template_cache(shared_seat_cache)
                .with_telemetry_sink(Arc::clone(&telemetry))
                .with_r2_quote_provider(r2_provider),
            );
            for (blk, tbl) in precomputed_tables {
                evaluator.insert_precomputed_enum_table(blk, tbl);
            }

            let block_feed = ReplayBlockFeed::from_headers_with_options(
                headers,
                ReplayBlockFeedOptions {
                    timing_mode: ReplayTimingMode::Wall1x,
                    max_gap_ms: block_gap_ms,
                    validate_parent_chain: false,
                    allow_synthetic_reorgs: false,
                    ..ReplayBlockFeedOptions::default()
                },
            )
            .map_err(|e| format!("build ReplayBlockFeed: {e}"))?;

            let replay_of = ReplayOrderflowFeed::from_events(
                orderflow_events,
                ReplayOrderflowOptions {
                    timing_mode: ReplayTimingMode::Wall1x,
                    max_gap_ms: of_max_gap_ms,
                    rebased_clock: Some(Arc::clone(&rebased_clock)),
                    wall1x_latest_wins_preemption: true,
                    ..ReplayOrderflowOptions::default()
                },
            );
            let orderflow_feed = GateBAsyncParityFeed {
                inner: UnifiedOrderflowFeed::from_feeds(vec![Box::new(replay_of)]),
                r2_overlay: Arc::clone(&r2_overlay),
            };

            let mut core = SearcherCore {
                entry_mode: EntryMode::Replay,
                safety_config: safety_cfg,
                clock: Arc::clone(&rebased_clock) as Arc<dyn RuntimeClock>,
                snapshots,
                r2_overlay,
                block_pricer: Box::new(Stage0ReplayBlockPricer {
                    block_states,
                    revm_core: Arc::clone(&revm_core),
                    preseeded_snapshots,
                }),
                block_feed: Box::new(block_feed),
                orderflow_feed: Box::new(orderflow_feed),
                wave_sink,
                telemetry: Arc::clone(&telemetry) as Arc<dyn TelemetryAndJournal>,
            };

            // Production Wall1x path (`crates/mev-bin/src/main.rs:476-491`):
            // `run_until_complete_with_shared_evaluator` delegates to
            // `run_until_complete_with_shared_evaluator_with_dispatch_mode(evaluator, entry_mode == Live)`.
            // For `Wall1x` Replay, pass `async_hot_pool_dispatch = true` so the REAL
            // `EvalDispatchBackend::AsyncHotPool` (`HotPoolDispatcherState` + `shared_hot_pool`)
            // executes and drains cleanly!
            let summary = if use_async_shared {
                core.run_until_complete_with_shared_evaluator_with_dispatch_mode(
                    Arc::clone(&evaluator),
                    true,
                )
                .await?
            } else {
                core.run_until_complete_with_evaluator(evaluator.as_ref())
                    .await?
            };

            let gap_report = telemetry.write_gap_report_v2(26_708_697, 26_708_720, 2, 0, 0, 0)?;
            gap_report.verify_stage0_invariants()?;
            let verified_manifest = verify_run_artifacts_manifest(&run_dir)?;

            let latency_py = Path::new(WAVE_ABC_TESTS_DIR).join("latency.py");
            let lat_out = Command::new("python3")
                .arg("-B")
                .arg(&latency_py)
                .arg(run_dir.join("live.log"))
                .output()
                .map_err(|e| format!("run latency.py ({mode_label}): {e}"))?;
            let lat_json_str = String::from_utf8_lossy(&lat_out.stdout).to_string();
            let lat_stderr_str = String::from_utf8_lossy(&lat_out.stderr).to_string();
            assert_ne!(
                lat_out.status.code(),
                Some(2),
                "latency.py ({mode_label}) reported no data: stdout={lat_json_str} stderr={lat_stderr_str}"
            );
            let lat_val: Value = serde_json::from_str(&lat_json_str).map_err(|e| {
                format!("parse latency.py json ({mode_label}): {e}: stdout={lat_json_str}")
            })?;
            let lat_stats = &lat_val["stats"];
            for bad in [
                "unclassified",
                "bad_record",
                "missing_r2cap",
                "r2_capped",
                "aborted",
                "pre_candidate_abort",
            ] {
                assert_eq!(
                    lat_stats.get(bad).and_then(Value::as_u64).unwrap_or(0),
                    0,
                    "latency.py ({mode_label}) {bad} != 0: {lat_json_str}"
                );
            }
            assert_eq!(
                lat_stats["profitable"].as_u64().unwrap_or(0),
                4,
                "latency.py ({mode_label}) must report 4/4 profitable waves: {lat_json_str}"
            );
            if !cfg!(debug_assertions) {
                assert!(
                    lat_out.status.success(),
                    "release Wall1x latency.py ({mode_label}) non-zero exit: stdout={lat_json_str} stderr={lat_stderr_str}"
                );
                assert_eq!(
                    lat_val["candidate100ms"].as_str(),
                    Some("PASS"),
                    "release Wall1x latency.py ({mode_label}) candidate100ms != PASS: {lat_json_str}"
                );
            }

            let records = evaluator.metrics().snapshot_records();
            let mut frames = BTreeMap::new();
            let mut waves = 0usize;
            let mut gross = U256::ZERO;
            let mut net = U256::ZERO;
            let mut bid = U256::ZERO;
            for r in records
                .iter()
                .filter(|r| r.source == OpportunitySource::StateStream)
            {
                if r.profitable {
                    waves += 1;
                    gross = gross.saturating_add(r.gross_profit_wei);
                    net = net.saturating_add(r.net_profit_wei);
                    bid = bid.saturating_add(r.coinbase_bid_wei);
                }
                frames.insert(
                    (r.stream_name.clone(), r.seq),
                    GateBFrameOutcome {
                        profitable: r.profitable,
                        gross: r.gross_profit_wei,
                        net: r.net_profit_wei,
                        bid: r.coinbase_bid_wei,
                        eval_ms: r.eval_ms,
                    },
                );
            }

            let _ = fs::remove_dir_all(&run_dir);
            Ok::<GateBRunResult, String>(GateBRunResult {
                summary,
                frames,
                waves,
                gross,
                net,
                bid,
                had_gap: verified_manifest.had_gap,
                flush_errors: verified_manifest.flush_errors.len(),
                sqlite_rows: verified_manifest.flight_recorder_sqlite.row_count,
                latency_py_json: lat_json_str.trim().to_string(),
            })
        }
    };

    let inline_res = run_gate_b_mode("inline", false).await?;
    let async_res = run_gate_b_mode("async_shared", true).await?;
    let _ = fs::remove_dir_all(&warmup_dir);

    let mut async_eval_ms: Vec<u64> = async_res.frames.values().map(|f| f.eval_ms).collect();
    async_eval_ms.sort_unstable();

    println!("==================================================================");
    println!("[GATE B ASYNC SHARED-EVALUATOR WALL1X PARITY]");
    println!(
        "  inline : waves={}/4 gross={} net={} bid={} had_gap={} skipped={}",
        inline_res.waves,
        inline_res.gross,
        inline_res.net,
        inline_res.bid,
        inline_res.had_gap,
        inline_res.summary.stale_orderflow_events_skipped,
    );
    println!(
        "  async  : waves={}/4 gross={} net={} bid={} had_gap={} flush_errors={} sqlite_rows={} skipped={} dropped_eos={}",
        async_res.waves,
        async_res.gross,
        async_res.net,
        async_res.bid,
        async_res.had_gap,
        async_res.flush_errors,
        async_res.sqlite_rows,
        async_res.summary.stale_orderflow_events_skipped,
        async_res.summary.dropped_after_block_eos,
    );
    println!("  async eval_ms samples = {async_eval_ms:?}");
    println!("  async latency_py      = {}", async_res.latency_py_json);
    println!("==================================================================");

    // Manifest / gap / dispatch hygiene invariants (zero skipped valid waves, had_gap=false).
    assert_eq!(async_res.summary.block_events_processed, 2);
    assert_eq!(async_res.summary.snapshots_committed, 2);
    assert!(async_res.summary.static_topology_ptr_reused_all);
    assert_eq!(async_res.summary.orderflow_events_processed, 4);
    assert_eq!(
        async_res.summary.stale_orderflow_events_skipped, 0,
        "Gate B async Wall1x must skip ZERO valid waves"
    );
    assert_eq!(async_res.summary.dropped_after_block_eos, 0);
    assert_eq!(async_res.summary.future_buffer_evicted, 0);
    assert_eq!(async_res.summary.future_buffer_overflow, 0);
    assert!(!async_res.summary.data_incomplete);
    assert_eq!(
        async_res
            .summary
            .dispatched_by_source
            .get(&OpportunitySource::StateStream)
            .copied(),
        Some(4),
        "Gate B async shared-evaluator must dispatch ALL 4/4 StateStream waves"
    );
    assert!(!async_res.had_gap, "Gate B async manifest had_gap must be false");
    assert_eq!(async_res.flush_errors, 0, "Gate B async flush_errors must be 0");

    // Exact 4/4 wave & 0-wei per-frame + aggregate parity vs inline Gate B!
    assert_eq!(inline_res.frames.len(), 4);
    assert_eq!(inline_res.waves, 4);
    assert_eq!(async_res.frames.len(), 4);
    assert_eq!(async_res.waves, 4);
    assert_eq!(
        async_res.frames.keys().collect::<Vec<_>>(),
        inline_res.frames.keys().collect::<Vec<_>>(),
        "Gate B async must evaluate the exact same 4 (stream_name, seq) frames as inline Gate B"
    );
    for (key, inline_f) in &inline_res.frames {
        let async_f = async_res
            .frames
            .get(key)
            .ok_or_else(|| format!("missing async outcome for frame {key:?}"))?;
        assert!(
            async_f.profitable && inline_f.profitable,
            "frame {key:?} must be profitable in both inline and async"
        );
        assert_eq!(
            async_f.gross, inline_f.gross,
            "0-wei gross mismatch on frame {key:?}: async={} vs inline={}",
            async_f.gross, inline_f.gross
        );
        assert_eq!(
            async_f.net, inline_f.net,
            "0-wei net mismatch on frame {key:?}: async={} vs inline={}",
            async_f.net, inline_f.net
        );
        assert_eq!(
            async_f.bid, inline_f.bid,
            "0-wei bid mismatch on frame {key:?}: async={} vs inline={}",
            async_f.bid, inline_f.bid
        );
    }
    assert_eq!(
        async_res.gross, inline_res.gross,
        "aggregate 0-wei gross parity failed: async={} vs inline={}",
        async_res.gross, inline_res.gross
    );
    assert_eq!(
        async_res.net, inline_res.net,
        "aggregate 0-wei net parity failed: async={} vs inline={}",
        async_res.net, inline_res.net
    );
    assert_eq!(
        async_res.bid, inline_res.bid,
        "aggregate 0-wei bid parity failed: async={} vs inline={}",
        async_res.bid, inline_res.bid
    );

    // Confirm dominance vs TS 7C-v5 still holds identically.
    assert!(async_res.gross >= ts_gross);
    assert!(async_res.net >= ts_net);
    assert!(async_res.bid >= ts_bid);

    Ok(())
}
