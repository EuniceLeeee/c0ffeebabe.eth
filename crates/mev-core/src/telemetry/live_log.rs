//! Canonical `live.log` structured line formatter shared identically by `live | replay | accept`.
//!
//! Hard invariants (`R-19`, ADR-002, ADR-009):
//! - ZERO per-mode log format divergence across `live | replay | accept`.
//! - Mandatory `[searcher/state-stream] ` prefix on every state-stream outcome line.
//! - ZERO unclassified `no_profitable_opportunity` strings (enforced by typed enum + validation).
//! - Mandatory `r2Cap=<n>`, `receivedAtMs`, `evalStartedAtMs`, `total`, `cycles`, and post-sign
//!   `firstWaveReadyAtMs` on profitable frames matching host `latency.py`, `abc-live.ts`, and `abc-perf.ts`.
//! - Strict credential/URL scrubbing matching `abc-journal.ts::sanitized`.

#![forbid(unsafe_code)]

use std::sync::OnceLock;

use indexmap::IndexMap;
use mev_contracts::{
    BlockTimingRecord, CausalStageTelemetry, CutoverSegmentTelemetry, EntryMode,
};
use regex::Regex;
use serde::{Deserialize, Serialize};

/// Canonical prefix required by `abc-live.ts::fullEvidence` and `latency.py`.
pub const STATE_STREAM_LOG_PREFIX: &str = "[searcher/state-stream] ";

/// Canonical prefix for Point 1 (`C12.1`) 7-segment cutover timing lines.
pub const CUTOVER_SEGMENTS_LOG_PREFIX: &str = "[searcher/cutover-segments] ";

/// Canonical prefix for Point 7 (`C12.1`) startup binary identity lines.
pub const BINARY_IDENTITY_LOG_PREFIX: &str = "[searcher/binary-identity] ";

/// Canonical prefix for `C14.1 ②b` secondary maker-slot (`slot >= 1`) summary lines in `live.log`.
///
/// Deliberately distinct from [`STATE_STREAM_LOG_PREFIX`] (`[searcher/state-stream] `) so
/// single-line-per-frame parsers (`scripts/live-smoke-score.sh`, `latency.py`) NEVER double-count
/// frames while preserving full per-slot observability!
pub const STATE_STREAM_MAKER_SLOT_LOG_PREFIX: &str = "[searcher/state-stream-maker-slot] ";

/// Canonical prefix for `C15.1` same-nonce scale-down safety rung summary lines in `live.log`.
///
/// Deliberately distinct from [`STATE_STREAM_LOG_PREFIX`] (`[searcher/state-stream] `) so
/// single-line-per-frame parsers (`scripts/live-smoke-score.sh`, `latency.py`) NEVER double-count
/// frames while preserving full per-rung observability identically in Live and Replay!
pub const STATE_STREAM_SCALE_DOWN_LOG_PREFIX: &str = "[searcher/state-stream-scale-down] ";

/// Canonical classified state-stream evaluation outcomes.
///
/// Intentionally omits the legacy unclassified `"no_profitable_opportunity"` label so
/// `latency.py` can NEVER observe `unclassified > 0`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StateStreamEvalOutcome {
    ProfitableOpportunity,
    NetProfitBelowThreshold,
    NoProfitableAmount,
    DeadlineOrAborted,
    NoOverlayCycles,
    NoProbeableEdges,
    Preempted,
    NoParentHead,
    RpcError,
}

impl StateStreamEvalOutcome {
    /// Exact wire string emitted into `live.log` (`outcome=...`) and `frame_lifecycle.evalOutcome`.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ProfitableOpportunity => "profitable_opportunity",
            Self::NetProfitBelowThreshold => "net_profit_below_threshold",
            Self::NoProfitableAmount => "no_profitable_amount",
            Self::DeadlineOrAborted => "deadline_or_aborted",
            Self::NoOverlayCycles => "no_overlay_cycles",
            Self::NoProbeableEdges => "no_probeable_edges",
            Self::Preempted => "preempted",
            Self::NoParentHead => "no_parent_head",
            Self::RpcError => "rpc_error",
        }
    }

    /// Parses a raw outcome string, strictly rejecting legacy unclassified `"no_profitable_opportunity"`.
    pub fn parse_strict(raw: &str) -> Result<Self, String> {
        match raw.trim() {
            "profitable_opportunity" => Ok(Self::ProfitableOpportunity),
            "net_profit_below_threshold" => Ok(Self::NetProfitBelowThreshold),
            "no_profitable_amount" => Ok(Self::NoProfitableAmount),
            "deadline_or_aborted" => Ok(Self::DeadlineOrAborted),
            "no_overlay_cycles" => Ok(Self::NoOverlayCycles),
            "no_probeable_edges" => Ok(Self::NoProbeableEdges),
            "preempted" => Ok(Self::Preempted),
            "no_parent_head" => Ok(Self::NoParentHead),
            "rpc_error" => Ok(Self::RpcError),
            "no_profitable_opportunity" => Err(
                "forbidden unclassified outcome 'no_profitable_opportunity'; classify as no_profitable_amount or net_profit_below_threshold".to_string(),
            ),
            other => Err(format!("unknown state-stream outcome '{other}'")),
        }
    }

    /// Returns `true` if this outcome is in `latency.py`'s exact 4-element candidate taxonomy.
    pub fn is_valid_candidate_outcome(self) -> bool {
        matches!(
            self,
            Self::ProfitableOpportunity
                | Self::NetProfitBelowThreshold
                | Self::NoProfitableAmount
                | Self::DeadlineOrAborted
        )
    }

    /// Validates `(outcome, cycles)` consistency against `latency.py` & `abc-live.ts` rules.
    pub fn validate_for_cycles(self, cycles: u32) -> Result<(), String> {
        if cycles > 0 && !self.is_valid_candidate_outcome() {
            return Err(format!(
                "outcome '{}' is invalid when cycles={} > 0 (must be profitable_opportunity, net_profit_below_threshold, no_profitable_amount, or deadline_or_aborted)",
                self.as_str(),
                cycles
            ));
        }
        if self == Self::ProfitableOpportunity && cycles == 0 {
            return Err("profitable_opportunity requires cycles > 0".to_string());
        }
        if self == Self::NoParentHead && cycles != 0 {
            return Err(format!(
                "no_parent_head requires cycles == 0, got {cycles}"
            ));
        }
        Ok(())
    }
}

/// Validates an `rpc_error` `reason` string against `abc-journal.ts::checkError`.
pub fn validate_rpc_error_reason(reason: &str) -> Result<(), String> {
    let trimmed = reason.trim();
    if trimmed.is_empty() {
        return Err("rpc_error requires a non-empty reason".to_string());
    }
    let (code, detail_opt) = match trimmed.split_once(':') {
        Some((c, d)) => (c, Some(d)),
        None => (trimmed, None),
    };
    let code_re = rpc_error_code_regex();
    if !code_re.is_match(code) {
        return Err(format!("invalid rpc_error reason code '{code}'"));
    }
    let lower = code.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "unknown" | "undefined" | "null" | "none" | "rpc_error"
    ) {
        return Err(format!("generic rpc_error reason code '{code}' forbidden"));
    }
    if let Some(detail) = detail_opt {
        if detail.trim().is_empty() {
            return Err(format!("rpc_error reason '{trimmed}' has empty detail after ':'"));
        }
    }
    Ok(())
}

fn rpc_error_code_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        // Static constant pattern; safe fallback matches lowercase ascii if ever needed.
        Regex::new(r"^[A-Za-z][A-Za-z0-9_.-]+$").unwrap_or_else(|_| Regex::new("^[a-z]+$").unwrap_or_else(|_| unreachable!()))
    })
}

fn kv_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(\w+)=([^\s]+)").unwrap_or_else(|_| unreachable!())
    })
}

fn ws_url_credential_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)\b(https?|wss?)://([^/\s\x22'<>\\]+)([^\s\x22'<>\\]*)")
            .unwrap_or_else(|_| unreachable!())
    })
}

fn secret_kv_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)\b(api[_-]?key|token|access_token|secret|clientSecret|auth|authorization|password|private[_-]?key)\s*[:=]\s*[^\s,\x22'&;]+",
        )
        .unwrap_or_else(|_| unreachable!())
    })
}

fn bearer_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)\bBearer\s+[A-Za-z0-9._~+/-]+=*").unwrap_or_else(|_| unreachable!())
    })
}

/// Redacts credentials, path tokens, and query strings from `ws://` / `wss://` URLs
/// to satisfy `abc-journal.ts::sanitized` (`^wss?:\/\/[a-z0-9.-]+(:\d+)?\/?$`).
pub fn redact_ws_url(raw: &str) -> String {
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();
    let (scheme, rest) = if let Some(r) = lower.strip_prefix("wss://") {
        ("wss://", &trimmed[6..6 + r.len()])
    } else if let Some(r) = lower.strip_prefix("ws://") {
        ("ws://", &trimmed[5..5 + r.len()])
    } else {
        return scrub_log_secrets(trimmed);
    };
    let authority = rest
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("")
        .rsplit('@')
        .next()
        .unwrap_or("");
    if authority.is_empty() {
        return format!("{scheme}redacted");
    }
    format!("{scheme}{authority}")
}

/// Scrubs URL paths/query tokens, Bearer headers, and secret key-value markers without
/// disturbing 64-hex Ethereum transaction or block hashes.
pub fn scrub_log_secrets(input: &str) -> String {
    let step1 = ws_url_credential_regex().replace_all(input, "$1://$2");
    let step2 = bearer_regex().replace_all(&step1, "Bearer [redacted]");
    let step3 = secret_kv_regex().replace_all(&step2, "$1=[redacted]");
    step3.replace("DO_NOT_LEAK_TOKEN", "[redacted]")
}

/// Extracts insertion-ordered `key=value` tokens from a canonical `[searcher/state-stream]` log line.
pub fn parse_state_stream_log_kv(line: &str) -> IndexMap<String, String> {
    let mut map = IndexMap::new();
    for cap in kv_regex().captures_iter(line) {
        if let (Some(k), Some(v)) = (cap.get(1), cap.get(2)) {
            map.insert(k.as_str().to_string(), v.as_str().to_string());
        }
    }
    map
}

/// Structured timing & outcome payload for a single `[searcher/state-stream]` log line.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateStreamLogRecord {
    pub stream_name: String,
    pub connection_epoch: u64,
    pub target_block: u64,
    pub seq: u64,
    pub outcome: StateStreamEvalOutcome,
    pub venues: u32,
    pub slots: u32,
    pub probed: u32,
    pub cycles: u32,
    /// Mandatory R2 cap counter (`r2Cap=0` required for full-coverage gate).
    pub r2_cap: u32,
    pub r2_ms: f64,
    pub enum_ms: f64,
    pub r3a_ms: f64,
    pub r3a_build_ms: f64,
    pub r3a_rust_ms: f64,
    pub total_ms: f64,
    pub closure_fallback: bool,
    pub received_at_ms: u64,
    pub queued_at_ms: u64,
    pub eval_started_at_ms: u64,
    /// Required whenever `outcome == StateStreamEvalOutcome::ProfitableOpportunity`.
    pub first_wave_ready_at_ms: Option<u64>,
    pub r2_cache_hit: Option<u32>,
    pub r2_wit_hit: Option<u32>,
    pub r2_dirty: Option<u32>,
    pub r2_loc_hit: Option<u32>,
    pub r2_loc_ms: Option<f64>,
    pub r3a_trials: Option<u32>,
    pub best_gross_wei: Option<String>,
    pub gas_used: Option<u64>,
    pub reason: Option<String>,
}

fn check_finite_non_neg(name: &str, v: f64) -> Result<(), String> {
    if !v.is_finite() || v < 0.0 {
        return Err(format!("invalid timing {name}={v} (must be finite >= 0)"));
    }
    Ok(())
}

impl StateStreamLogRecord {
    /// Validates all `latency.py`, `abc-live.ts`, and `abc-perf.ts` invariants and formats
    /// the canonical `[searcher/state-stream] ...` line.
    pub fn format_line(&self) -> Result<String, String> {
        let stream = self.stream_name.trim();
        if stream.is_empty() || stream.chars().any(char::is_whitespace) {
            return Err(format!("invalid stream_name '{}'", self.stream_name));
        }
        self.outcome.validate_for_cycles(self.cycles)?;
        if self.received_at_ms == 0 {
            return Err("received_at_ms must be > 0".to_string());
        }
        if self.eval_started_at_ms < self.received_at_ms {
            return Err(format!(
                "eval_started_at_ms ({}) < received_at_ms ({})",
                self.eval_started_at_ms, self.received_at_ms
            ));
        }
        check_finite_non_neg("r2_ms", self.r2_ms)?;
        check_finite_non_neg("enum_ms", self.enum_ms)?;
        check_finite_non_neg("r3a_ms", self.r3a_ms)?;
        check_finite_non_neg("r3a_build_ms", self.r3a_build_ms)?;
        check_finite_non_neg("r3a_rust_ms", self.r3a_rust_ms)?;
        check_finite_non_neg("total_ms", self.total_ms)?;
        if let Some(loc_ms) = self.r2_loc_ms {
            check_finite_non_neg("r2_loc_ms", loc_ms)?;
        }
        if self.outcome == StateStreamEvalOutcome::ProfitableOpportunity {
            match self.first_wave_ready_at_ms {
                Some(ready) if ready >= self.received_at_ms => {}
                Some(ready) => {
                    return Err(format!(
                        "first_wave_ready_at_ms ({ready}) < received_at_ms ({})",
                        self.received_at_ms
                    ));
                }
                None => {
                    return Err(
                        "profitable_opportunity requires first_wave_ready_at_ms".to_string(),
                    );
                }
            }
        }
        if self.outcome == StateStreamEvalOutcome::RpcError {
            let reason = self
                .reason
                .as_deref()
                .ok_or_else(|| "rpc_error requires structured reason".to_string())?;
            validate_rpc_error_reason(reason)?;
        }

        let queue_ms = self.eval_started_at_ms.saturating_sub(self.queued_at_ms.min(self.eval_started_at_ms));
        let closure_fb = u8::from(self.closure_fallback);

        let mut out = format!(
            "{STATE_STREAM_LOG_PREFIX}stream={stream} connectionEpoch={} target={} seq={} outcome={} venues={} slots={} probed={} cycles={} r2Cap={} r2={:.2}ms enum={:.2}ms r3a={:.2}ms r3aBuild={:.2}ms r3aRustMs={:.2}ms total={:.2}ms closureFb={closure_fb} receivedAtMs={} queuedAtMs={} evalStartedAtMs={} queueMs={queue_ms}",
            self.connection_epoch,
            self.target_block,
            self.seq,
            self.outcome.as_str(),
            self.venues,
            self.slots,
            self.probed,
            self.cycles,
            self.r2_cap,
            self.r2_ms,
            self.enum_ms,
            self.r3a_ms,
            self.r3a_build_ms,
            self.r3a_rust_ms,
            self.total_ms,
            self.received_at_ms,
            self.queued_at_ms,
            self.eval_started_at_ms,
        );

        if let Some(v) = self.r2_cache_hit {
            out.push_str(&format!(" r2CacheHit={v}"));
        }
        if let Some(v) = self.r2_wit_hit {
            out.push_str(&format!(" r2WitHit={v}"));
        }
        if let Some(v) = self.r2_dirty {
            out.push_str(&format!(" r2Dirty={v}"));
        }
        if let Some(v) = self.r2_loc_hit {
            out.push_str(&format!(" r2LocHit={v}"));
        }
        if let Some(v) = self.r2_loc_ms {
            out.push_str(&format!(" r2LocMs={v:.2}ms"));
        }
        if let Some(v) = self.r3a_trials {
            out.push_str(&format!(" r3aTrials={v}"));
        }
        if let Some(ref gross) = self.best_gross_wei {
            out.push_str(&format!(" bestGross={}", gross.trim()));
        }
        if let Some(gas) = self.gas_used {
            out.push_str(&format!(" gas={gas}"));
        }
        if let Some(ready_ms) = self.first_wave_ready_at_ms {
            out.push_str(&format!(" firstWaveReadyAtMs={ready_ms}"));
        }
        if let Some(ref reason) = self.reason {
            let safe = scrub_log_secrets(reason.trim()).replace(char::is_whitespace, "_");
            if !safe.is_empty() {
                out.push_str(&format!(" reason={safe}"));
            }
        }
        Ok(out)
    }

    /// Formats the canonical `[searcher/state-stream] ...` line and, when `Some(causal)` is
    /// provided, appends additive `k=v` fields covering the 7 fixed causal observation points
    /// (`C12.1`). When `causal` is `None`, returns byte-identical output to [`Self::format_line`].
    pub fn format_line_with_causal(
        &self,
        causal: Option<&CausalStageTelemetry>,
    ) -> Result<String, String> {
        let mut out = self.format_line()?;
        let Some(c) = causal else {
            return Ok(out);
        };
        let tx_open_cnt = c.r2_tx_open_count.saturating_add(c.r3a_tx_open_count);
        let tx_open_us = c.r2_tx_open_us.saturating_add(c.r3a_tx_open_us);
        let winner_kind = c
            .winner_kind
            .as_deref()
            .map(|s| scrub_log_secrets(s.trim()).replace(char::is_whitespace, "_"))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "none".to_string());
        out.push_str(&format!(
            " admWaitUs={} wkWaitUs={} cpuUs={} syncWaitUs={} cancelWasteUs={} wallUs={} usefulUs={} tierYield={} r2MissProbes={} r2ParseDiffUs={} r2TxOpenCnt={} r2TxOpenUs={} r2CpuUs={} enumOvUs={} enumDeepWaitUs={} enumTimeout={} tplHit={} tplColdMiss={} tplBuildUs={} postCutoverColdMiss={} r3aCpuUs={} r3aTxOpenCnt={} r3aTxOpenUs={} allRevSeats={} probe3AllRevSeats={} full6AllRevSeats={} r3aCancelTrials={} r3aPreCancelCpuUs={} r3aPostCancelCpuUs={} sessReused={} txOpenCnt={} txOpenUs={} settleUs={} firstWaveHop={} firstE2eUs={} waveUpgrades={} preemptedAfterEmit={} enumMaxHop={} r3aMaxHop={} r3aEntered={} packedCycles={} winnerKind={}",
            c.admission_wait_us,
            c.worker_wait_us,
            c.cpu_time_us,
            c.sync_wait_us,
            c.cancel_waste_us,
            c.wall_time_us,
            c.useful_work_us,
            c.tier_yield_count,
            c.r2_missing_probes,
            c.r2_parse_diff_us,
            c.r2_tx_open_count,
            c.r2_tx_open_us,
            c.r2_cpu_time_us,
            c.enum_overlay_us,
            c.enum_base_deep_wait_us,
            u8::from(c.enum_timed_out),
            c.tpl_hit,
            c.tpl_cold_miss,
            c.tpl_build_us,
            u8::from(c.post_cutover_cold_miss),
            c.r3a_cpu_time_us,
            c.r3a_tx_open_count,
            c.r3a_tx_open_us,
            c.r3a_all_revert_seats,
            c.r3a_probe3_all_revert_seats,
            c.r3a_full6_all_revert_seats,
            c.r3a_cancelled_trials_executed,
            c.r3a_pre_cancel_cpu_us,
            c.r3a_post_cancel_cpu_us,
            c.r3a_session_reused,
            tx_open_cnt,
            tx_open_us,
            c.settle_us,
            c.first_wave_hop,
            c.first_e2e_us,
            c.wave_upgrades,
            u8::from(c.preempted_after_emit),
            c.enum_max_hop_done,
            c.r3a_max_hop_done,
            u8::from(c.r3a_entered),
            c.packed_cycles,
            winner_kind,
        ));
        if let Some(v) = c.preemption_latency_us {
            out.push_str(&format!(" preemptUs={v}"));
        }
        if let Some(v) = c.e2e_us {
            out.push_str(&format!(" e2eUs={v}"));
        }
        if let Some(v) = c.rss_kb {
            out.push_str(&format!(" rssKb={v}"));
        }
        if let Some(v) = c.eval_records_len {
            out.push_str(&format!(" evalRecLen={v}"));
        }
        if let Some(v) = c.chunk_count {
            out.push_str(&format!(" chunkCount={v}"));
        }
        Ok(out)
    }
}

/// Emits a structured Point 1 (`C12.1`) 7-segment cutover timing line with prefix
/// `[searcher/cutover-segments] `.
pub fn format_cutover_segments_line(seg: &CutoverSegmentTelemetry) -> String {
    format!(
        "{CUTOVER_SEGMENTS_LOG_PREFIX}block={} mdbxWaitUs={} getLogsUs={} l0PriceUs={} enumTableUs={} probeRefreshUs={} publishUs={} totalUs={} superseded={}",
        seg.block_number,
        seg.mdbx_wait_us,
        seg.get_logs_us,
        seg.l0_price_us,
        seg.enum_table_us,
        seg.probe_refresh_us,
        seg.publish_us,
        seg.total_us,
        seg.superseded,
    )
}

/// Emits a structured Point 7 (`C12.1`) startup binary identity line with prefix
/// `[searcher/binary-identity] binaryGitSha=... readyManifestCommit=...`.
pub fn format_startup_identity_line(
    binary_git_sha: &str,
    ready_manifest_commit: Option<&str>,
) -> String {
    let clean_bin = scrub_log_secrets(binary_git_sha.trim()).replace(char::is_whitespace, "_");
    let bin_sha = if clean_bin.is_empty() {
        "unknown"
    } else {
        clean_bin.as_str()
    };
    let manifest_commit = ready_manifest_commit
        .map(|s| scrub_log_secrets(s.trim()).replace(char::is_whitespace, "_"))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "none".to_string());
    format!(
        "{BINARY_IDENTITY_LOG_PREFIX}binaryGitSha={bin_sha} readyManifestCommit={manifest_commit}"
    )
}

/// Structured summary marker for an independent secondary maker-slot (`maker_slot >= 1`)
/// `StateStream` wave sharing the same EOA nonce as `slot0` (`C14.1 ②b`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateStreamMakerSlotLogRecord {
    pub stream_name: String,
    pub connection_epoch: u64,
    pub target_block: u64,
    pub seq: u64,
    pub maker_slot: usize,
    pub logical_replacement_uuid: String,
    pub disposition: String,
    pub gross_profit_wei: String,
    pub coinbase_bid_wei: String,
    pub net_profit_wei: String,
    pub gas_used: u64,
    pub gas_limit: u64,
    pub hops: u32,
    pub packed_cycles: u16,
    pub winner_kind: String,
    pub signed_tx_hash: Option<String>,
}

/// Emits a structured single-line `[searcher/state-stream-maker-slot] ...` summary marker for
/// secondary disjoint-maker waves (`maker_slot >= 1`) without disturbing `[searcher/state-stream]`
/// single-line-per-frame parsers (`live-smoke-score.sh`, `latency.py`).
pub fn format_state_stream_maker_slot_line(rec: &StateStreamMakerSlotLogRecord) -> String {
    let clean_token = |raw: &str, fallback: &str| -> String {
        let s = scrub_log_secrets(raw.trim()).replace(char::is_whitespace, "_");
        if s.is_empty() {
            fallback.to_string()
        } else {
            s
        }
    };
    let stream = clean_token(&rec.stream_name, "unknown");
    let uuid = clean_token(&rec.logical_replacement_uuid, "none");
    let disp = clean_token(&rec.disposition, "unknown");
    let gross = clean_token(&rec.gross_profit_wei, "0");
    let bid = clean_token(&rec.coinbase_bid_wei, "0");
    let net = clean_token(&rec.net_profit_wei, "0");
    let winner_kind = clean_token(&rec.winner_kind, "single");
    let tx_hash = rec
        .signed_tx_hash
        .as_deref()
        .map(|h| clean_token(h, "none"))
        .unwrap_or_else(|| "none".to_string());
    format!(
        "{STATE_STREAM_MAKER_SLOT_LOG_PREFIX}stream={stream} connectionEpoch={} target={} seq={} makerSlot={} uuid={uuid} disposition={disp} gross={gross} bid={bid} net={net} gasUsed={} gasLimit={} hops={} packedCycles={} winnerKind={winner_kind} txHash={tx_hash}",
        rec.connection_epoch,
        rec.target_block,
        rec.seq,
        rec.maker_slot,
        rec.gas_used,
        rec.gas_limit,
        rec.hops,
        rec.packed_cycles,
    )
}

/// Structured summary marker for a `C15.1` same-nonce scale-down safety rung (`slot0-scale3500`)
/// emitted identically in Live and Replay (`live.log`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateStreamScaleDownLogRecord {
    pub stream_name: String,
    pub connection_epoch: u64,
    pub target_block: u64,
    pub seq: u64,
    pub maker_slot: String,
    pub scale_down_bps: u16,
    pub logical_replacement_uuid: String,
    pub disposition: String,
    pub primary_amount_in_raw: String,
    pub scaled_amount_in_raw: String,
    pub gross_profit_wei: String,
    pub coinbase_bid_wei: String,
    pub net_profit_wei: String,
    pub gas_used: u64,
    pub gas_limit: u64,
    pub hops: u32,
    pub fast_patch: bool,
    pub eval_wall_us: u64,
    pub signed_tx_hash: Option<String>,
}

/// Emits a structured single-line `[searcher/state-stream-scale-down] ...` marker line without
/// disturbing `[searcher/state-stream]` single-line-per-frame parsers (`live-smoke-score.sh`,
/// `latency.py`).
pub fn format_state_stream_scale_down_line(rec: &StateStreamScaleDownLogRecord) -> String {
    let clean_token = |raw: &str, fallback: &str| -> String {
        let s = scrub_log_secrets(raw.trim()).replace(char::is_whitespace, "_");
        if s.is_empty() {
            fallback.to_string()
        } else {
            s
        }
    };
    let stream = clean_token(&rec.stream_name, "unknown");
    let maker_slot = clean_token(&rec.maker_slot, "slot0-scale");
    let uuid = clean_token(&rec.logical_replacement_uuid, "none");
    let disp = clean_token(&rec.disposition, "unknown");
    let primary_amt = clean_token(&rec.primary_amount_in_raw, "0");
    let scaled_amt = clean_token(&rec.scaled_amount_in_raw, "0");
    let gross = clean_token(&rec.gross_profit_wei, "0");
    let bid = clean_token(&rec.coinbase_bid_wei, "0");
    let net = clean_token(&rec.net_profit_wei, "0");
    let tx_hash = rec
        .signed_tx_hash
        .as_deref()
        .map(|h| clean_token(h, "none"))
        .unwrap_or_else(|| "none".to_string());
    format!(
        "{STATE_STREAM_SCALE_DOWN_LOG_PREFIX}stream={stream} connectionEpoch={} target={} seq={} makerSlot={maker_slot} scaleDownBps={} uuid={uuid} disposition={disp} primaryAmt={primary_amt} scaledAmt={scaled_amt} gross={gross} bid={bid} net={net} gasUsed={} gasLimit={} hops={} fastPatch={} evalWallUs={} txHash={tx_hash}",
        rec.connection_epoch,
        rec.target_block,
        rec.seq,
        rec.scale_down_bps,
        rec.gas_used,
        rec.gas_limit,
        rec.hops,
        u8::from(rec.fast_patch),
        rec.eval_wall_us,
    )
}

/// Emits the canonical affirmative dry-run / mode bootstrap line matched by `abc-perf.ts::dry`.
pub fn format_bootstrap_mode_line(mode: EntryMode, dry_run: bool, run_id: &str) -> String {
    let mode_str = match mode {
        EntryMode::Live => "live",
        EntryMode::Replay => "replay",
        EntryMode::Accept => "accept",
    };
    let flag = if dry_run { "1" } else { "0" };
    format!(
        "[searcher/bootstrap] SEARCHER_DRY_RUN={flag} dryRun={dry_run} mode={mode_str} runId={}",
        scrub_log_secrets(run_id)
    )
}

/// Emits a structured `publication-observer` or `endpoint-prewarm` timing line matching `abc-live.ts::blockTiming`.
pub fn format_block_timing_line(timing: &BlockTimingRecord) -> Result<String, String> {
    check_finite_non_neg("wall_ms", timing.wall_ms)?;
    if timing.source_block == 0 {
        return Err("BlockTimingRecord.source_block must be > 0".to_string());
    }
    let json = serde_json::to_string(timing)
        .map_err(|e| format!("serialize BlockTimingRecord failed: {e}"))?;
    let prefix = if timing.phase.replace('_', "-") == "publication-observer" {
        "[searcher/pricing-local-phase]"
    } else {
        "[searcher/block-timing]"
    };
    Ok(format!("{prefix} {json}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_log_record() -> StateStreamLogRecord {
        let base_ms = 1_798_950_000_000u64;
        StateStreamLogRecord {
            stream_name: "bombora".to_string(),
            connection_epoch: 1,
            target_block: 26_950_001,
            seq: 7,
            outcome: StateStreamEvalOutcome::ProfitableOpportunity,
            venues: 4,
            slots: 12,
            probed: 8,
            cycles: 16,
            r2_cap: 0,
            r2_ms: 2.0,
            enum_ms: 3.5,
            r3a_ms: 8.2,
            r3a_build_ms: 0.2,
            r3a_rust_ms: 8.0,
            total_ms: 14.0,
            closure_fallback: false,
            received_at_ms: base_ms,
            queued_at_ms: base_ms,
            eval_started_at_ms: base_ms + 1,
            first_wave_ready_at_ms: Some(base_ms + 15),
            r2_cache_hit: Some(2),
            r2_wit_hit: Some(2),
            r2_dirty: Some(8),
            r2_loc_hit: None,
            r2_loc_ms: None,
            r3a_trials: Some(6),
            best_gross_wei: Some("10000000000000000".to_string()),
            gas_used: Some(210_000),
            reason: None,
        }
    }

    #[test]
    fn hop_rate_causal_serde_defaults_and_live_log_formatting() {
        let legacy: CausalStageTelemetry =
            serde_json::from_str(r#"{"firstWaveHop":3,"preemptedAfterEmit":true}"#)
                .expect("legacy CausalStageTelemetry JSON must deserialize with defaults");
        assert_eq!(legacy.enum_max_hop_done, 0);
        assert_eq!(legacy.r3a_max_hop_done, 0);
        assert!(!legacy.r3a_entered);

        let rec = sample_log_record();
        let plain = rec.format_line().expect("format plain line");
        assert_eq!(
            rec.format_line_with_causal(None).expect("format causal=None"),
            plain
        );
        assert!(!plain.contains("enumMaxHop="));

        let full_causal = CausalStageTelemetry {
            first_wave_hop: 3,
            first_e2e_us: 15_000,
            wave_upgrades: 1,
            preempted_after_emit: false,
            enum_max_hop_done: 6,
            r3a_max_hop_done: 6,
            r3a_entered: true,
            ..CausalStageTelemetry::default()
        };
        let full_line = rec
            .format_line_with_causal(Some(&full_causal))
            .expect("format full causal");
        assert!(full_line.contains("preemptedAfterEmit=0 enumMaxHop=6 r3aMaxHop=6 r3aEntered=1"));
        let kv_full = parse_state_stream_log_kv(&full_line);
        assert_eq!(kv_full.get("enumMaxHop").map(String::as_str), Some("6"));
        assert_eq!(kv_full.get("r3aMaxHop").map(String::as_str), Some("6"));
        assert_eq!(kv_full.get("r3aEntered").map(String::as_str), Some("1"));

        let mid_causal = CausalStageTelemetry {
            first_wave_hop: 3,
            first_e2e_us: 15_000,
            wave_upgrades: 0,
            preempted_after_emit: true,
            enum_max_hop_done: 4,
            r3a_max_hop_done: 3,
            r3a_entered: true,
            ..CausalStageTelemetry::default()
        };
        let mid_line = rec
            .format_line_with_causal(Some(&mid_causal))
            .expect("format mid causal");
        assert!(mid_line.contains("preemptedAfterEmit=1 enumMaxHop=4 r3aMaxHop=3 r3aEntered=1"));
        let kv_mid = parse_state_stream_log_kv(&mid_line);
        assert_eq!(kv_mid.get("enumMaxHop").map(String::as_str), Some("4"));
        assert_eq!(kv_mid.get("r3aMaxHop").map(String::as_str), Some("3"));
        assert_eq!(kv_mid.get("r3aEntered").map(String::as_str), Some("1"));
    }

    #[test]
    fn c14_1_maker_slot_log_line_preserves_single_frame_parser_and_parses_kv() {
        let line = format_state_stream_maker_slot_line(&StateStreamMakerSlotLogRecord {
            stream_name: "titan-eu".to_string(),
            connection_epoch: 2,
            target_block: 26_736_284,
            seq: 19,
            maker_slot: 1,
            logical_replacement_uuid: "state-stream:titan-eu:slot1:26736284".to_string(),
            disposition: "submitted".to_string(),
            gross_profit_wei: "25000000000000000".to_string(),
            coinbase_bid_wei: "24000000000000000".to_string(),
            net_profit_wei: "500000000000000".to_string(),
            gas_used: 180_000,
            gas_limit: 260_000,
            hops: 2,
            packed_cycles: 1,
            winner_kind: "single".to_string(),
            signed_tx_hash: Some(format!("0x{}", "ab".repeat(32))),
        });
        assert!(line.starts_with(STATE_STREAM_MAKER_SLOT_LOG_PREFIX));
        assert!(
            !line.contains("[searcher/state-stream]"),
            "maker-slot marker MUST NOT match [searcher/state-stream] single-frame parser: {line}"
        );
        let kv = parse_state_stream_log_kv(&line);
        assert_eq!(kv.get("stream").map(String::as_str), Some("titan-eu"));
        assert_eq!(kv.get("makerSlot").map(String::as_str), Some("1"));
        assert_eq!(
            kv.get("uuid").map(String::as_str),
            Some("state-stream:titan-eu:slot1:26736284")
        );
        assert_eq!(kv.get("disposition").map(String::as_str), Some("submitted"));
        assert_eq!(kv.get("gasUsed").map(String::as_str), Some("180000"));
        assert_eq!(kv.get("gasLimit").map(String::as_str), Some("260000"));
    }

    #[test]
    fn c15_scale_down_and_chunk_count_live_log_formatting() {
        let rec = sample_log_record();
        let chunk_causal = CausalStageTelemetry {
            chunk_count: Some(8),
            packed_cycles: 1,
            winner_kind: Some("single".to_string()),
            ..CausalStageTelemetry::default()
        };
        let chunk_line = rec
            .format_line_with_causal(Some(&chunk_causal))
            .expect("format chunked line");
        assert!(chunk_line.contains("chunkCount=8"));
        let kv_c = parse_state_stream_log_kv(&chunk_line);
        assert_eq!(kv_c.get("chunkCount").map(String::as_str), Some("8"));

        let sd_line = format_state_stream_scale_down_line(&StateStreamScaleDownLogRecord {
            stream_name: "titan-eu".to_string(),
            connection_epoch: 1,
            target_block: 26_740_500,
            seq: 19,
            maker_slot: "slot0-scale3500".to_string(),
            scale_down_bps: 3_500,
            logical_replacement_uuid: "state-stream:titan-eu:scale3500:26740500".to_string(),
            disposition: "submitted".to_string(),
            primary_amount_in_raw: "1000000000000000000".to_string(),
            scaled_amount_in_raw: "350000000000000000".to_string(),
            gross_profit_wei: "120000000000000".to_string(),
            coinbase_bid_wei: "95000000000000".to_string(),
            net_profit_wei: "5000000000000".to_string(),
            gas_used: 180_000,
            gas_limit: 260_000,
            hops: 2,
            fast_patch: true,
            eval_wall_us: 420,
            signed_tx_hash: Some(format!("0x{}", "cd".repeat(32))),
        });
        assert!(sd_line.starts_with(STATE_STREAM_SCALE_DOWN_LOG_PREFIX));
        assert!(!sd_line.contains("[searcher/state-stream]"));
        let kv_sd = parse_state_stream_log_kv(&sd_line);
        assert_eq!(kv_sd.get("makerSlot").map(String::as_str), Some("slot0-scale3500"));
        assert_eq!(kv_sd.get("scaleDownBps").map(String::as_str), Some("3500"));
        assert_eq!(kv_sd.get("fastPatch").map(String::as_str), Some("1"));
    }
}
