#!/usr/bin/env bash
set -euo pipefail

# C12.1: 25-Block Live Smoke 7-Point Auto-Scorer
# Pure bash + python3 (standard library only, ZERO external deps, ZERO hardcoded block numbers).
#
# Usage:
#   scripts/live-smoke-score.sh <run_dir> [--baseline-report <json>] [--reth-rpc <http://127.0.0.1:8545>] [--json-out <path>] [--expected-git-sha <sha>]

if [[ $# -lt 1 ]]; then
  echo "Usage: $0 <run_dir> [--baseline-report <json>] [--reth-rpc <http://127.0.0.1:8545>] [--json-out <path>] [--expected-git-sha <sha>]" >&2
  exit 2
fi

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  echo "Usage: $0 <run_dir> [--baseline-report <json>] [--reth-rpc <http://127.0.0.1:8545>] [--json-out <path>] [--expected-git-sha <sha>]"
  exit 0
fi

exec python3 - "$@" <<'PYEOF'
import argparse
import glob
import json
import math
import os
import re
import sys
import urllib.error
import urllib.request
from collections import Counter, defaultdict

CANONICAL_OUTCOMES = {
    "profitable_opportunity",
    "net_profit_below_threshold",
    "no_profitable_amount",
    "deadline_or_aborted",
    "no_overlay_cycles",
    "no_probeable_edges",
    "preempted",
    "no_parent_head",
    "rpc_error",
}

HOP_LEVELS = (2, 3, 4, 5, 6)

PRE_ENUM_REASONS = {
    "cancelled_in_r2",
    "cancelled_before_eval",
    "cancelled_in_enum_table",
    "empty_topology",
    "quote_expired",
    "invalid_quote_expiry",
}

PRE_ENUM_OUTCOMES = {
    "no_parent_head",
    "no_probeable_edges",
    "rpc_error",
}

KV_RE = re.compile(r"(\w+)=([^\s]+)")


def parse_kv(line: str) -> dict:
    return {m.group(1): m.group(2) for m in KV_RE.finditer(line)}


def parse_ms(raw):
    if raw is None:
        return None
    s = str(raw).strip()
    if s.endswith("ms"):
        s = s[:-2]
    try:
        v = float(s)
        return v if math.isfinite(v) else None
    except ValueError:
        return None


def parse_int(raw):
    if raw is None:
        return None
    s = str(raw).strip()
    try:
        return int(s)
    except ValueError:
        try:
            f = float(s)
            return int(round(f)) if math.isfinite(f) else None
        except ValueError:
            return None


def parse_bool(raw):
    if raw is None:
        return None
    s = str(raw).strip().lower()
    if s in ("1", "true", "yes"):
        return True
    if s in ("0", "false", "no"):
        return False
    return None


def quantiles(values):
    clean = sorted(v for v in values if v is not None and math.isfinite(float(v)))
    n = len(clean)
    if n == 0:
        return {"count": 0, "p50": None, "p90": None, "max": None}

    def pick(p):
        idx = int(math.ceil(n * p)) - 1
        idx = max(0, min(n - 1, idx))
        v = clean[idx]
        return round(float(v), 3) if isinstance(v, float) else v

    return {
        "count": n,
        "p50": pick(0.50),
        "p90": pick(0.90),
        "max": pick(1.00),
    }


def pct(num, den):
    if not den:
        return None
    return round((float(num) * 100.0) / float(den), 2)


def fmt_pct(v) -> str:
    return f"{v:.2f}%" if isinstance(v, (int, float)) else "n/a"


def normalize_winner_kind(raw) -> str | None:
    if raw is None:
        return None
    s = str(raw).strip()
    if not s or s.lower() in ("none", "null"):
        return None
    return s


def classify_packing_wave(packed_cycles, winner_kind):
    wk = normalize_winner_kind(winner_kind)
    wk_lower = (wk or "").lower()
    is_packed = (packed_cycles is not None and packed_cycles >= 2) or (
        "packed" in wk_lower or "0x16" in wk_lower
    )
    if is_packed:
        cyc = packed_cycles if (packed_cycles is not None and packed_cycles >= 2) else 2
        return ("packed_0x16", cyc, wk or "packed_0x16")
    if (packed_cycles is not None and packed_cycles == 1) or wk_lower == "single":
        return ("single", 1, wk or "single")
    return (None, None, wk)


def classify_builder_receipt(accepted, http_status, error_raw) -> str:
    if accepted is True:
        return "accepted"
    err_str = (error_raw or "").strip()
    err_lower = err_str.lower()
    has_error = bool(err_str) and err_lower not in ("none", "null", "false", "ok")
    if (
        http_status is not None
        and 200 <= http_status < 300
        and not (
            has_error
            and any(
                tok in err_lower
                for tok in ("timeout", "timed_out", "connect", "connection", "transport")
            )
        )
    ):
        return "rejected"
    if http_status is not None and (http_status == 0 or http_status < 200 or http_status >= 300):
        return "error"
    if has_error:
        return "error"
    return "rejected"


def detect_shadow_maker_slot(obj: dict) -> str:
    ms = obj.get("makerSlot")
    if ms is not None:
        s = str(ms).strip().lower()
        if "scale" in s:
            return s
        if s in ("1", "slot1") or "slot1" in s:
            return "slot1"
        if s in ("0", "slot0"):
            return "slot0"
    sbps = parse_int(obj.get("scaleDownBps") or obj.get("scale_down_bps"))
    bm = str(obj.get("bundleMode") or "").lower()
    ru = str(obj.get("replacementUuid") or "").lower()
    if sbps is not None or "-scale" in bm or ":scale" in ru:
        slot_base = "slot1" if ("slot1" in bm or ":slot1:" in ru) else "slot0"
        if sbps is not None:
            return f"{slot_base}-scale{sbps}"
        m = re.search(r"scale(\d+)", ru) or re.search(r"scale(\d+)", bm)
        if m:
            return f"{slot_base}-scale{m.group(1)}"
        return f"{slot_base}-scale"
    if "slot1" in bm or ":slot1:" in ru:
        return "slot1"
    return "slot0"


def compute_checkpoints_jsonl_summary(run_dir: str) -> dict:
    """Summarizes `<run_dir>/checkpoints.jsonl` (`cp-audit-v1`) when present."""
    cp_path = os.path.join(run_dir, "checkpoints.jsonl")
    if not os.path.isfile(cp_path):
        return {
            "checkpointsJsonlPresent": False,
            "checkpointsTotal": 0,
            "checkpointsSchemaVersions": {},
            "checkpointsByKind": {},
            "checkpointsBySource": {},
            "checkpointsByMakerSlot": {},
            "checkpointsInvalidLines": 0,
        }

    total = 0
    invalid = 0
    schema_versions = Counter()
    by_kind = Counter()
    by_source = Counter()
    by_slot = Counter()
    kind_map = {
        "CP-1": "CP-1",
        "CP1": "CP-1",
        "CP1INGRESS": "CP-1",
        "CP-2": "CP-2",
        "CP2": "CP-2",
        "CP2QUOTES": "CP-2",
        "CP-3": "CP-3",
        "CP3": "CP-3",
        "CP3ENUMSEATS": "CP-3",
        "CP-4": "CP-4",
        "CP4": "CP-4",
        "CP4SETTLEBID": "CP-4",
        "CP-5": "CP-5",
        "CP5": "CP-5",
        "CP5SUBMITRECEIPT": "CP-5",
    }

    with open(cp_path, "r", encoding="utf-8", errors="replace") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                invalid += 1
                continue
            if not isinstance(obj, dict):
                invalid += 1
                continue
            sv = obj.get("schema_version") or obj.get("schemaVersion")
            if sv:
                schema_versions[str(sv)] += 1
            raw_k = obj.get("checkpoint") or obj.get("checkpoint_kind") or obj.get("checkpointKind")
            k_norm = kind_map.get(str(raw_k or "").strip().upper().replace("_", "-"))
            if not k_norm:
                invalid += 1
                continue
            total += 1
            by_kind[k_norm] += 1
            src = str(obj.get("source") or obj.get("stream_name") or obj.get("streamName") or "unknown").strip().lower()
            by_source[src] += 1
            ms = obj.get("maker_slot") or obj.get("makerSlot")
            if ms:
                by_slot[str(ms)] += 1

    return {
        "checkpointsJsonlPresent": True,
        "checkpointsTotal": total,
        "checkpointsSchemaVersions": dict(sorted(schema_versions.items())),
        "checkpointsByKind": {k: by_kind[k] for k in ("CP-1", "CP-2", "CP-3", "CP-4", "CP-5") if by_kind[k] > 0},
        "checkpointsBySource": dict(sorted(by_source.items())),
        "checkpointsByMakerSlot": dict(sorted(by_slot.items())),
        "checkpointsInvalidLines": invalid,
    }


def compute_packing_0x16_summary(
    run_dir: str,
    live_profitable_frames: list,
    live_packing_by_key: dict,
    live_log_packing_instrumented_frames: int,
    live_packing_by_slot_key: dict | None = None,
) -> tuple[dict, dict]:
    """Computes `[Packing0x16]` wave/cycle/net-profit breakdown, shadow gasUsed vs gasLimit, and slot0/slot1 stats."""
    shadow_path = os.path.join(run_dir, "state-stream-shadow.jsonl")
    shadow_rows = []
    gas_used_vals = []
    gas_limit_vals = []
    shadow_streams = set()
    frame_slots = defaultdict(set)
    slot_counters = {
        "slot0": {"waves": 0, "single": 0, "packed": 0, "net_wei": 0, "packed_net_wei": 0},
        "slot1": {"waves": 0, "single": 0, "packed": 0, "net_wei": 0, "packed_net_wei": 0},
        "scale_down": {"waves": 0, "single": 0, "packed": 0, "net_wei": 0, "packed_net_wei": 0},
    }
    chunked_waves = 0

    if os.path.isfile(shadow_path):
        with open(shadow_path, "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if obj.get("accepted") is False:
                    continue
                stream_norm = (obj.get("streamName") or "unknown").strip().lower() or "unknown"
                tb = parse_int(obj.get("targetBlock")) or 0
                seq = parse_int(obj.get("snapshotSeq")) or 0
                slot = detect_shadow_maker_slot(obj)
                slot_bucket = "scale_down" if "scale" in slot else slot
                shadow_streams.add(stream_norm)
                if slot_bucket in ("slot0", "slot1"):
                    frame_slots[(stream_norm, tb, seq)].add(slot_bucket)
                cc = parse_int(obj.get("chunkCount") or obj.get("chunk_count"))
                if cc is not None and cc >= 2:
                    chunked_waves += 1
                gu = parse_int(obj.get("gasUsed"))
                gl = parse_int(obj.get("gasLimit"))
                if gu is not None:
                    gas_used_vals.append(gu)
                if gl is not None:
                    gas_limit_vals.append(gl)
                net_wei = parse_int(obj.get("netProfitWei"))
                pc = parse_int(obj.get("packedCycles"))
                wk = normalize_winner_kind(obj.get("winnerKind"))
                if pc is None and wk is None:
                    if live_packing_by_slot_key and (stream_norm, tb, seq, slot) in live_packing_by_slot_key:
                        pc, wk = live_packing_by_slot_key[(stream_norm, tb, seq, slot)]
                    elif slot == "slot0":
                        pc, wk = live_packing_by_key.get((stream_norm, tb, seq), (None, None))
                shadow_rows.append(
                    {
                        "packedCycles": pc,
                        "winnerKind": wk,
                        "netProfitWei": net_wei,
                        "slot": slot_bucket,
                    }
                )

    if shadow_rows:
        source = "shadow"
        records = shadow_rows
    else:
        source = "live.log"
        records = [
            {
                "packedCycles": item.get("packedCycles"),
                "winnerKind": item.get("winnerKind"),
                "netProfitWei": None,
                "slot": "slot0",
            }
            for item in live_profitable_frames
        ]

    total_waves = len(records)
    single_waves = 0
    packed_waves = 0
    uninstrumented_waves = 0
    packed_cycles_hist = Counter()
    winner_kind_counts = Counter()
    total_net_wei = 0
    single_net_wei = 0
    packed_net_wei = 0
    has_net_profit_data = False

    for rec in records:
        kind, cyc, wk_label = classify_packing_wave(rec["packedCycles"], rec["winnerKind"])
        net_wei = rec["netProfitWei"]
        slot_k = rec.get("slot") if rec.get("slot") in slot_counters else "slot0"
        if source == "shadow":
            slot_counters[slot_k]["waves"] += 1
        if net_wei is not None:
            has_net_profit_data = True
            total_net_wei += net_wei
            if source == "shadow":
                slot_counters[slot_k]["net_wei"] += net_wei
        if kind == "packed_0x16":
            packed_waves += 1
            if source == "shadow":
                slot_counters[slot_k]["packed"] += 1
            if cyc is not None:
                packed_cycles_hist[cyc] += 1
            if wk_label:
                winner_kind_counts[wk_label] += 1
            if net_wei is not None:
                packed_net_wei += net_wei
                if source == "shadow":
                    slot_counters[slot_k]["packed_net_wei"] += net_wei
        elif kind == "single":
            single_waves += 1
            if source == "shadow":
                slot_counters[slot_k]["single"] += 1
            packed_cycles_hist[1] += 1
            if wk_label:
                winner_kind_counts[wk_label] += 1
            if net_wei is not None:
                single_net_wei += net_wei
        else:
            uninstrumented_waves += 1

    instrumented_waves = single_waves + packed_waves
    available = instrumented_waves > 0 or live_log_packing_instrumented_frames > 0
    multi_slot_frames = sum(1 for sls in frame_slots.values() if len(sls) >= 2)
    multi_slot_waves = sum(len(sls) for sls in frame_slots.values() if len(sls) >= 2)

    packing_summary = {
        "available": available,
        "source": source,
        "totalProfitableWaves": total_waves,
        "instrumentedWaves": instrumented_waves,
        "uninstrumentedWaves": uninstrumented_waves,
        "singleCycleWaves": single_waves if available else None,
        "singleCyclePct": pct(single_waves, total_waves) if available else None,
        "packed0x16Waves": packed_waves if available else None,
        "packed0x16Pct": pct(packed_waves, total_waves) if available else None,
        "packedCyclesHistogram": {
            str(k): packed_cycles_hist[k] for k in sorted(packed_cycles_hist.keys())
        },
        "winnerKindCounts": dict(sorted(winner_kind_counts.items())),
        "hasNetProfitData": has_net_profit_data,
        "totalNetProfitWei": str(total_net_wei) if has_net_profit_data else None,
        "singleNetProfitWei": str(single_net_wei) if (has_net_profit_data and available) else None,
        "packedNetProfitWei": str(packed_net_wei) if (has_net_profit_data and available) else None,
        "packedNetProfitSharePct": (
            pct(packed_net_wei, total_net_wei)
            if (has_net_profit_data and available and total_net_wei > 0)
            else None
        ),
        "shadowGasUsed": quantiles(gas_used_vals),
        "shadowGasLimit": quantiles(gas_limit_vals),
    }

    slot_meta = {
        "shadowSource": source == "shadow",
        "shadowTotalWaves": len(shadow_rows),
        "shadowSlot0Waves": slot_counters["slot0"]["waves"],
        "shadowSlot1Waves": slot_counters["slot1"]["waves"],
        "shadowScaleDownWaves": slot_counters["scale_down"]["waves"],
        "shadowChunkedWaves": chunked_waves,
        "shadowStreams": sorted(shadow_streams),
        "multiSlotFramesCount": multi_slot_frames,
        "multiSlotWavesCount": multi_slot_waves,
        "slot0Packed0x16Waves": slot_counters["slot0"]["packed"] if available else None,
        "slot0Packed0x16NetShare": (
            pct(slot_counters["slot0"]["packed_net_wei"], slot_counters["slot0"]["net_wei"])
            if (available and slot_counters["slot0"]["net_wei"] > 0)
            else None
        ),
        "slot1Packed0x16Waves": slot_counters["slot1"]["packed"] if available else None,
        "slot1Packed0x16NetShare": (
            pct(slot_counters["slot1"]["packed_net_wei"], slot_counters["slot1"]["net_wei"])
            if (available and slot_counters["slot1"]["net_wei"] > 0)
            else None
        ),
    }
    return packing_summary, slot_meta


def new_hop_bucket() -> dict:
    return {
        "valid_frames": 0,
        "enum_present_frames": 0,
        "r3a_present_frames": 0,
        "reached_enum": 0,
        "reached_r3a": 0,
        "enum_all": {h: 0 for h in HOP_LEVELS},
        "enum_reached": {h: 0 for h in HOP_LEVELS},
        "r3a_all": {h: 0 for h in HOP_LEVELS},
        "r3a_reached": {h: 0 for h in HOP_LEVELS},
    }


def finalize_hop_rates(counts_by_hop: dict, denom: int, available: bool) -> dict:
    hops = {}
    for h in HOP_LEVELS:
        key = f"h{h}"
        if not available:
            hops[key] = {"count": None, "ratePct": None}
        else:
            cnt = counts_by_hop[h]
            hops[key] = {"count": cnt, "ratePct": pct(cnt, denom)}
    return {
        "available": available,
        "denominator": denom if available else 0,
        "hops": hops,
    }


def finalize_hop_bucket(hb: dict) -> dict:
    enum_avail = hb["enum_present_frames"] > 0
    r3a_avail = hb["r3a_present_frames"] > 0
    return {
        "available": enum_avail or r3a_avail,
        "validFrames": hb["valid_frames"],
        "enumInstrumentedFrames": hb["enum_present_frames"],
        "r3aInstrumentedFrames": hb["r3a_present_frames"],
        "reachedEnumFrames": hb["reached_enum"] if enum_avail else 0,
        "reachedR3aFrames": hb["reached_r3a"] if r3a_avail else 0,
        "enumAllFrames": finalize_hop_rates(hb["enum_all"], hb["valid_frames"], enum_avail),
        "enumReached": finalize_hop_rates(hb["enum_reached"], hb["reached_enum"], enum_avail),
        "r3aAllFrames": finalize_hop_rates(hb["r3a_all"], hb["valid_frames"], r3a_avail),
        "r3aReached": finalize_hop_rates(hb["r3a_reached"], hb["reached_r3a"], r3a_avail),
    }


def probe_reth_rpc(rpc_url: str) -> dict:
    payload = json.dumps(
        {"jsonrpc": "2.0", "id": 1, "method": "eth_blockNumber", "params": []}
    ).encode("utf-8")
    req = urllib.request.Request(
        rpc_url,
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=3.0) as resp:
            body = json.loads(resp.read().decode("utf-8", errors="replace"))
        hex_num = body.get("result")
        head_block = int(hex_num, 16) if isinstance(hex_num, str) and hex_num.startswith("0x") else None
        return {"url": rpc_url, "reachable": head_block is not None, "headBlock": head_block, "error": None}
    except Exception as exc:
        return {"url": rpc_url, "reachable": False, "headBlock": None, "error": str(exc)}


def compute_four_dim_from_artifacts(run_dir: str, live_profitable_frames: list) -> dict:
    """Computes 4-dim profitability rollup directly from shadow/journal/live.log artifacts."""
    overall = {"waves": 0, "groups": set(), "blocks": set(), "routes": set()}
    by_stream = defaultdict(lambda: {"waves": 0, "groups": set(), "blocks": set(), "routes": set()})

    def add_wave(stream: str, target_block: int, group_uuid: str, route_key: str):
        s_norm = (stream or "unknown").strip().lower() or "unknown"
        g_norm = (group_uuid or f"state-stream:{s_norm}:{target_block}").strip().lower()
        r_norm = (route_key or f"block:{target_block}:unknown").strip()
        for bucket in (overall, by_stream[s_norm]):
            bucket["waves"] += 1
            bucket["groups"].add(g_norm)
            bucket["blocks"].add(target_block)
            bucket["routes"].add((target_block, r_norm))

    shadow_path = os.path.join(run_dir, "state-stream-shadow.jsonl")
    shadow_count = 0
    if os.path.isfile(shadow_path):
        with open(shadow_path, "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if obj.get("accepted") is False:
                    continue
                stream = obj.get("streamName") or "unknown"
                tb = parse_int(obj.get("targetBlock")) or 0
                group = obj.get("replacementUuid") or f"state-stream:{stream}:{tb}"
                edges = obj.get("edgeIds")
                if isinstance(edges, list) and edges:
                    route_key = "->".join(str(e) for e in edges)
                else:
                    route_key = f"seq:{stream}:{obj.get('snapshotSeq', shadow_count)}"
                add_wave(stream, tb, group, route_key)
                shadow_count += 1

    if shadow_count == 0:
        # Fallback to rotated state-stream-frames*.jsonl `frame_lifecycle` records
        frame_files = sorted(glob.glob(os.path.join(run_dir, "state-stream-frames*.jsonl")))
        lc_count = 0
        for fp in frame_files:
            with open(fp, "r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        obj = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if obj.get("type") != "frame_lifecycle":
                        continue
                    if obj.get("evalOutcome") != "profitable_opportunity":
                        continue
                    if obj.get("lifecycleOutcome") == "rejected":
                        continue
                    stream = obj.get("streamName") or "unknown"
                    tb = parse_int(obj.get("targetBlock")) or 0
                    seq = parse_int(obj.get("seq")) or lc_count
                    group = f"state-stream:{stream}:{tb}"
                    route_key = f"seq:{stream}:{seq}"
                    facts = obj.get("recordingFacts")
                    if isinstance(facts, dict):
                        cycs = facts.get("cycleExecutions")
                        if isinstance(cycs, list):
                            for cyc in cycs:
                                if isinstance(cyc, dict) and cyc.get("edgeIds"):
                                    route_key = "->".join(str(e) for e in cyc["edgeIds"])
                                    break
                    add_wave(stream, tb, group, route_key)
                    lc_count += 1

        if lc_count == 0:
            for item in live_profitable_frames:
                stream = item.get("stream", "unknown")
                tb = item.get("targetBlock", 0)
                seq = item.get("seq", 0)
                add_wave(stream, tb, f"state-stream:{stream}:{tb}", f"seq:{stream}:{seq}")

    def finalize(b):
        return {
            "profitableWaves": b["waves"],
            "logicalReplacementGroups": len(b["groups"]),
            "profitableTargetBlocks": len(b["blocks"]),
            "uniqueRouteOpportunities": len(b["routes"]),
        }

    out = finalize(overall)
    out["byStream"] = {k: finalize(by_stream[k]) for k in sorted(by_stream.keys())}
    return out


def score_run_dir(run_dir: str, reth_rpc: str | None) -> dict:
    live_log_path = os.path.join(run_dir, "live.log")
    manifest_path = os.path.join(run_dir, "run-artifacts-manifest.json")
    causal_summary_path = os.path.join(run_dir, "causal-telemetry-summary.json")

    manifest = None
    if os.path.isfile(manifest_path):
        try:
            with open(manifest_path, "r", encoding="utf-8", errors="replace") as fh:
                manifest = json.load(fh)
        except Exception:
            manifest = None

    causal_summary = None
    if os.path.isfile(causal_summary_path):
        try:
            with open(causal_summary_path, "r", encoding="utf-8", errors="replace") as fh:
                causal_summary = json.load(fh)
        except Exception:
            causal_summary = None

    # Point 1 accumulators
    cutover_segs = {
        "mdbxWaitUs": [],
        "getLogsUs": [],
        "l0PriceUs": [],
        "enumTableUs": [],
        "probeRefreshUs": [],
        "publishUs": [],
        "totalUs": [],
    }
    cutover_superseded = 0
    pub_observer_wall_ms = []

    # Point 2 accumulators
    queue_ms_vals = []
    adm_wait_us_vals = []
    wk_wait_us_vals = []
    sync_wait_us_vals = []
    cancel_waste_us_vals = []
    tier_yield_vals = []
    preempt_us_vals = []
    preempted_count = 0
    deadline_or_aborted_count = 0

    # Point 3 accumulators (Real R2)
    r2_ms_vals = []
    r2_cpu_us_vals = []
    r2_dirty_vals = []
    r2_cache_hit_sum = 0
    r2_wit_hit_sum = 0
    r2_miss_probes_sum = 0
    r2_parse_diff_us_vals = []
    r2_tx_open_cnt_vals = []
    r2_tx_open_us_vals = []

    # Point 4 accumulators (Enum)
    enum_ms_vals = []
    cycles_vals = []
    closure_fb_count = 0
    enum_ov_us_vals = []
    enum_deep_wait_us_vals = []
    enum_timeout_count = 0

    # Point 5 accumulators (Template cache)
    r3a_build_ms_vals = []
    tpl_hit_sum = 0
    tpl_cold_miss_sum = 0
    tpl_build_us_vals = []
    post_cutover_cold_miss_frames = 0
    causal_frames_count = 0

    # Point 6 accumulators (R3a)
    r3a_ms_vals = []
    r3a_rust_ms_vals = []
    r3a_cpu_us_vals = []
    r3a_trials_vals = []
    all_rev_seats_sum = 0
    probe3_all_rev_seats_sum = 0
    full6_all_rev_seats_sum = 0
    r3a_cancel_trials_sum = 0
    r3a_pre_cancel_cpu_us_vals = []
    r3a_post_cancel_cpu_us_vals = []
    sess_reused_sum = 0
    r3a_tx_open_cnt_sum = 0
    r3a_tx_open_us_sum = 0

    # Point 7 accumulators (Settlement & health)
    total_ms_vals = []
    e2e_ms_vals = []
    cpu_us_vals = []
    settle_us_vals = []
    rss_kb_series = []
    outcome_counts = Counter()
    rpc_error_count = 0
    unclassified_count = 0
    valid_frames = 0
    target_blocks_seen = set()
    binary_git_sha = None
    ready_manifest_commit = None
    live_profitable_frames = []

    # C12.3C-2 FirstEmit accumulators (backward-tolerant when absent on C12.1 logs)
    first_e2e_ms_vals = []
    first_wave_hop_hist = Counter()
    wave_upgrades_sum = 0
    wave_upgraded_frames = 0
    preempted_after_emit_saved_wins = 0

    # Per-hop completion accumulators split between Enum and R3a (backward-tolerant on older logs)
    hop_overall = new_hop_bucket()
    hop_by_stream = defaultdict(new_hop_bucket)

    # C13-2 `0x16` packing & builder-receipt accumulators (backward-tolerant on older/dry-run logs)
    live_log_packing_instrumented_frames = 0
    live_packing_by_key = {}
    live_packing_by_slot_key = {}
    live_log_maker_slot1_lines = 0
    live_log_scale_down_lines = 0
    r3a_entered_frames_count = 0
    r3a_trials_gt0_frames_count = 0
    builder_receipts_total = 0
    builder_receipts_accepted = 0
    builder_receipts_rejected = 0
    builder_receipts_error = 0
    builder_receipts_elapsed_ms = []
    builder_receipts_by_builder = defaultdict(
        lambda: {
            "total": 0,
            "accepted": 0,
            "rejected": 0,
            "error": 0,
            "http_4xx_5xx": 0,
            "http_statuses": Counter(),
            "error_reasons": Counter(),
            "elapsed_ms": [],
        }
    )

    if os.path.isfile(live_log_path):
        with open(live_log_path, "r", encoding="utf-8", errors="replace") as fh:
            for raw_line in fh:
                line = raw_line.strip()
                if not line:
                    continue

                if "[searcher/state-stream-scale-down]" in line:
                    live_log_scale_down_lines += 1
                    continue

                if "[searcher/state-stream-maker-slot]" in line:
                    live_log_maker_slot1_lines += 1
                    kv = parse_kv(line)
                    st_norm = (kv.get("stream") or "unknown").strip().lower() or "unknown"
                    tb_s = parse_int(kv.get("target")) or 0
                    seq_s = parse_int(kv.get("seq")) or 0
                    ms_val = (kv.get("makerSlot") or "1").strip().lower()
                    slot_lbl = "slot1" if ms_val in ("1", "slot1") else f"slot{ms_val}"
                    pc_s = parse_int(kv.get("packedCycles"))
                    wk_s = normalize_winner_kind(kv.get("winnerKind"))
                    if pc_s is not None or wk_s is not None:
                        live_packing_by_slot_key[(st_norm, tb_s, seq_s, slot_lbl)] = (pc_s, wk_s)
                    continue

                if "[searcher/builder-receipt]" in line:
                    kv = parse_kv(line)
                    builder = (kv.get("builder") or "unknown").strip() or "unknown"
                    accepted = parse_bool(kv.get("accepted"))
                    http_status = parse_int(kv.get("httpStatus"))
                    err_raw = kv.get("error")
                    if "error=" in line:
                        err_full = line.split("error=", 1)[1].strip()
                    else:
                        err_full = err_raw or ""
                    elapsed_ms = parse_ms(kv.get("elapsedMs"))
                    bucket_kind = classify_builder_receipt(accepted, http_status, err_full or err_raw)
                    builder_receipts_total += 1
                    b_rec = builder_receipts_by_builder[builder]
                    b_rec["total"] += 1
                    b_rec["http_statuses"][str(http_status) if http_status is not None else "none"] += 1
                    if http_status is not None and http_status >= 400:
                        b_rec["http_4xx_5xx"] += 1
                    if bucket_kind == "accepted":
                        builder_receipts_accepted += 1
                        b_rec["accepted"] += 1
                    elif bucket_kind == "rejected":
                        builder_receipts_rejected += 1
                        b_rec["rejected"] += 1
                    else:
                        builder_receipts_error += 1
                        b_rec["error"] += 1
                    if err_full and err_full.lower() not in ("none", "null", "ok", "false"):
                        b_rec["error_reasons"][err_full[:120]] += 1
                    if elapsed_ms is not None:
                        builder_receipts_elapsed_ms.append(elapsed_ms)
                        b_rec["elapsed_ms"].append(elapsed_ms)
                    continue

                if "[searcher/binary-identity]" in line:
                    kv = parse_kv(line)
                    if kv.get("binaryGitSha"):
                        binary_git_sha = kv["binaryGitSha"]
                    if kv.get("readyManifestCommit"):
                        ready_manifest_commit = kv["readyManifestCommit"]
                    continue

                if "[searcher/cutover-segments]" in line:
                    kv = parse_kv(line)
                    for k in cutover_segs:
                        v = parse_int(kv.get(k))
                        if v is not None:
                            cutover_segs[k].append(v)
                    if parse_bool(kv.get("superseded")) is True:
                        cutover_superseded += 1
                    continue

                if "[searcher/pricing-local-phase]" in line or "[searcher/block-timing]" in line:
                    brace = line.find("{")
                    if brace >= 0:
                        try:
                            obj = json.loads(line[brace:])
                            phase = str(obj.get("phase", "")).replace("_", "-")
                            if phase == "publication-observer":
                                wm = parse_ms(obj.get("wallMs"))
                                if wm is not None:
                                    pub_observer_wall_ms.append(wm)
                        except json.JSONDecodeError:
                            pass
                    continue

                if "[searcher/state-stream]" not in line:
                    continue

                kv = parse_kv(line)
                outcome = kv.get("outcome")
                if not outcome:
                    continue

                valid_frames += 1
                outcome_counts[outcome] += 1
                if outcome == "no_profitable_opportunity" or outcome not in CANONICAL_OUTCOMES:
                    unclassified_count += 1
                if outcome == "rpc_error":
                    rpc_error_count += 1
                if outcome == "preempted":
                    preempted_count += 1
                if outcome == "deadline_or_aborted":
                    deadline_or_aborted_count += 1

                tb = parse_int(kv.get("target"))
                if tb is not None and tb > 0:
                    target_blocks_seen.add(tb)
                seq = parse_int(kv.get("seq")) or 0
                stream_norm_raw = (kv.get("stream") or "unknown").strip().lower() or "unknown"
                has_packing_kv = ("packedCycles" in kv) or ("winnerKind" in kv)
                if has_packing_kv:
                    live_log_packing_instrumented_frames += 1
                packed_cycles_kv = parse_int(kv.get("packedCycles"))
                winner_kind_kv = normalize_winner_kind(kv.get("winnerKind"))
                if outcome == "profitable_opportunity":
                    live_profitable_frames.append(
                        {
                            "stream": kv.get("stream", "unknown"),
                            "targetBlock": tb or 0,
                            "seq": seq,
                            "packedCycles": packed_cycles_kv,
                            "winnerKind": winner_kind_kv,
                        }
                    )
                    if packed_cycles_kv is not None or winner_kind_kv is not None:
                        live_packing_by_key[(stream_norm_raw, tb or 0, seq)] = (
                            packed_cycles_kv,
                            winner_kind_kv,
                        )

                # Point 2: Scheduler & contention
                qm = parse_ms(kv.get("queueMs"))
                if qm is not None:
                    queue_ms_vals.append(qm)
                for key, target_list in (
                    ("admWaitUs", adm_wait_us_vals),
                    ("wkWaitUs", wk_wait_us_vals),
                    ("syncWaitUs", sync_wait_us_vals),
                    ("cancelWasteUs", cancel_waste_us_vals),
                    ("tierYield", tier_yield_vals),
                    ("preemptUs", preempt_us_vals),
                ):
                    v = parse_int(kv.get(key))
                    if v is not None:
                        target_list.append(v)

                # Point 3: Real R2
                r2_m = parse_ms(kv.get("r2"))
                if r2_m is not None:
                    r2_ms_vals.append(r2_m)
                r2_cpu = parse_int(kv.get("r2CpuUs"))
                if r2_cpu is not None:
                    r2_cpu_us_vals.append(r2_cpu)
                r2_dirty = parse_int(kv.get("r2Dirty"))
                if r2_dirty is not None:
                    r2_dirty_vals.append(r2_dirty)
                r2_ch = parse_int(kv.get("r2CacheHit"))
                if r2_ch is not None:
                    r2_cache_hit_sum += r2_ch
                r2_wh = parse_int(kv.get("r2WitHit"))
                if r2_wh is not None:
                    r2_wit_hit_sum += r2_wh
                r2_mp = parse_int(kv.get("r2MissProbes"))
                if r2_mp is not None:
                    r2_miss_probes_sum += r2_mp
                r2_pd = parse_int(kv.get("r2ParseDiffUs"))
                if r2_pd is not None:
                    r2_parse_diff_us_vals.append(r2_pd)
                tx_cnt = parse_int(kv.get("r2TxOpenCnt"))
                if tx_cnt is None:
                    tx_cnt = parse_int(kv.get("txOpenCnt"))
                if tx_cnt is not None:
                    r2_tx_open_cnt_vals.append(tx_cnt)
                tx_us = parse_int(kv.get("r2TxOpenUs"))
                if tx_us is None:
                    tx_us = parse_int(kv.get("txOpenUs"))
                if tx_us is not None:
                    r2_tx_open_us_vals.append(tx_us)

                # Point 4: Enum
                em = parse_ms(kv.get("enum"))
                if em is not None:
                    enum_ms_vals.append(em)
                cyc = parse_int(kv.get("cycles"))
                if cyc is not None:
                    cycles_vals.append(cyc)
                if parse_bool(kv.get("closureFb")) is True:
                    closure_fb_count += 1
                e_ov = parse_int(kv.get("enumOvUs"))
                if e_ov is not None:
                    enum_ov_us_vals.append(e_ov)
                e_dw = parse_int(kv.get("enumDeepWaitUs"))
                if e_dw is not None:
                    enum_deep_wait_us_vals.append(e_dw)
                if parse_bool(kv.get("enumTimeout")) is True or (
                    kv.get("reason") and "enum_timeout" in kv["reason"].lower()
                ):
                    enum_timeout_count += 1

                # Point 5: Template cache
                rb = parse_ms(kv.get("r3aBuild"))
                if rb is not None:
                    r3a_build_ms_vals.append(rb)
                th = parse_int(kv.get("tplHit"))
                tcm = parse_int(kv.get("tplColdMiss"))
                if th is not None or tcm is not None:
                    causal_frames_count += 1
                if th is not None:
                    tpl_hit_sum += th
                if tcm is not None:
                    tpl_cold_miss_sum += tcm
                tbu = parse_int(kv.get("tplBuildUs"))
                if tbu is not None:
                    tpl_build_us_vals.append(tbu)
                if parse_bool(kv.get("postCutoverColdMiss")) is True:
                    post_cutover_cold_miss_frames += 1

                # Point 6: R3a
                r3_m = parse_ms(kv.get("r3a"))
                if r3_m is not None:
                    r3a_ms_vals.append(r3_m)
                r3_rm = parse_ms(kv.get("r3aRustMs"))
                if r3_rm is not None:
                    r3a_rust_ms_vals.append(r3_rm)
                r3_cpu = parse_int(kv.get("r3aCpuUs"))
                if r3_cpu is not None:
                    r3a_cpu_us_vals.append(r3_cpu)
                r3_tr = parse_int(kv.get("r3aTrials"))
                if r3_tr is not None:
                    r3a_trials_vals.append(r3_tr)
                    if r3_tr > 0:
                        r3a_trials_gt0_frames_count += 1
                if parse_bool(kv.get("r3aEntered")) is True:
                    r3a_entered_frames_count += 1
                ars = parse_int(kv.get("allRevSeats"))
                if ars is not None:
                    all_rev_seats_sum += ars
                p3_ars = parse_int(kv.get("probe3AllRevSeats"))
                if p3_ars is not None:
                    probe3_all_rev_seats_sum += p3_ars
                f6_ars = parse_int(kv.get("full6AllRevSeats"))
                if f6_ars is not None:
                    full6_all_rev_seats_sum += f6_ars
                r3_ct = parse_int(kv.get("r3aCancelTrials"))
                if r3_ct is not None:
                    r3a_cancel_trials_sum += r3_ct
                r3_pre_cpu = parse_int(kv.get("r3aPreCancelCpuUs"))
                if r3_pre_cpu is not None:
                    r3a_pre_cancel_cpu_us_vals.append(r3_pre_cpu)
                r3_post_cpu = parse_int(kv.get("r3aPostCancelCpuUs"))
                if r3_post_cpu is not None:
                    r3a_post_cancel_cpu_us_vals.append(r3_post_cpu)
                sr = parse_int(kv.get("sessReused"))
                if sr is not None:
                    sess_reused_sum += sr
                r3_txc = parse_int(kv.get("r3aTxOpenCnt"))
                if r3_txc is not None:
                    r3a_tx_open_cnt_sum += r3_txc
                r3_txu = parse_int(kv.get("r3aTxOpenUs"))
                if r3_txu is not None:
                    r3a_tx_open_us_sum += r3_txu

                # Point 7: Settlement & health
                tot_m = parse_ms(kv.get("total"))
                if tot_m is not None:
                    total_ms_vals.append(tot_m)
                cpu_u = parse_int(kv.get("cpuUs"))
                if cpu_u is not None:
                    cpu_us_vals.append(cpu_u)
                set_u = parse_int(kv.get("settleUs"))
                if set_u is not None:
                    settle_us_vals.append(set_u)
                rss_v = parse_int(kv.get("rssKb"))
                if rss_v is not None:
                    rss_kb_series.append(rss_v)

                e2e_us = parse_int(kv.get("e2eUs"))
                if e2e_us is not None:
                    e2e_ms_vals.append(e2e_us / 1000.0)
                else:
                    rec_at = parse_int(kv.get("receivedAtMs"))
                    ready_at = parse_int(kv.get("firstWaveReadyAtMs"))
                    eval_at = parse_int(kv.get("evalStartedAtMs"))
                    if rec_at is not None and ready_at is not None and ready_at >= rec_at:
                        e2e_ms_vals.append(float(ready_at - rec_at))
                    elif rec_at is not None and eval_at is not None and tot_m is not None:
                        e2e_ms_vals.append(float(max(0, eval_at - rec_at)) + tot_m)
                    elif tot_m is not None:
                        e2e_ms_vals.append(tot_m)

                # C12.3C-2 FirstEmit metrics (backward-tolerant on C12.1 logs)
                fwh = parse_int(kv.get("firstWaveHop"))
                fe2e_us = parse_int(kv.get("firstE2eUs"))
                if fwh is not None and fwh > 0:
                    first_wave_hop_hist[f"h{fwh}"] += 1
                    if fe2e_us is not None:
                        first_e2e_ms_vals.append(fe2e_us / 1000.0)
                elif fe2e_us is not None and fe2e_us > 0:
                    first_e2e_ms_vals.append(fe2e_us / 1000.0)
                wu = parse_int(kv.get("waveUpgrades"))
                if wu is not None and wu > 0:
                    wave_upgrades_sum += wu
                    wave_upgraded_frames += 1
                if parse_bool(kv.get("preemptedAfterEmit")) is True:
                    preempted_after_emit_saved_wins += 1

                # Per-hop completion tracking (strictly backward-tolerant when absent on older logs)
                stream_norm = (kv.get("stream") or "unknown").strip().lower() or "unknown"
                enum_mh = parse_int(kv.get("enumMaxHop"))
                r3a_mh = parse_int(kv.get("r3aMaxHop"))
                r3a_ent = parse_bool(kv.get("r3aEntered"))
                reason_norm = (kv.get("reason") or "").strip().lower()
                for hb in (hop_overall, hop_by_stream[stream_norm]):
                    hb["valid_frames"] += 1
                    if enum_mh is not None:
                        hb["enum_present_frames"] += 1
                        reached_enum = (enum_mh > 0) or (
                            reason_norm not in PRE_ENUM_REASONS
                            and outcome not in PRE_ENUM_OUTCOMES
                        )
                        if reached_enum:
                            hb["reached_enum"] += 1
                        for h in HOP_LEVELS:
                            if enum_mh >= h:
                                hb["enum_all"][h] += 1
                                if reached_enum:
                                    hb["enum_reached"][h] += 1
                    if r3a_mh is not None and r3a_ent is not None:
                        hb["r3a_present_frames"] += 1
                        if r3a_ent:
                            hb["reached_r3a"] += 1
                        for h in HOP_LEVELS:
                            if r3a_mh >= h:
                                hb["r3a_all"][h] += 1
                                if r3a_ent:
                                    hb["r3a_reached"][h] += 1

    # Augment Point 1 / Point 7 identity & 4-dim profitability from causal-telemetry-summary.json if available
    if isinstance(causal_summary, dict):
        if binary_git_sha is None and causal_summary.get("binaryGitSha"):
            binary_git_sha = str(causal_summary["binaryGitSha"])
        if ready_manifest_commit is None and causal_summary.get("readyManifestCommit"):
            ready_manifest_commit = str(causal_summary["readyManifestCommit"])
        if len(cutover_segs["totalUs"]) == 0 and isinstance(causal_summary.get("cutoverSegments"), list):
            for seg in causal_summary["cutoverSegments"]:
                if not isinstance(seg, dict):
                    continue
                for k in cutover_segs:
                    v = parse_int(seg.get(k))
                    if v is not None:
                        cutover_segs[k].append(v)
                if seg.get("superseded") is True:
                    cutover_superseded += 1

    profitability_four_dim = None
    if isinstance(causal_summary, dict) and isinstance(causal_summary.get("profitabilityFourDim"), dict):
        p4 = causal_summary["profitabilityFourDim"]
        if (parse_int(p4.get("profitableWaves")) or 0) > 0:
            profitability_four_dim = p4
    if profitability_four_dim is None:
        profitability_four_dim = compute_four_dim_from_artifacts(run_dir, live_profitable_frames)

    rss_summary = {
        "samples": len(rss_kb_series),
        "firstKb": rss_kb_series[0] if rss_kb_series else None,
        "lastKb": rss_kb_series[-1] if rss_kb_series else None,
        "minKb": min(rss_kb_series) if rss_kb_series else None,
        "maxKb": max(rss_kb_series) if rss_kb_series else None,
        "growthMaxMinusFirstKb": (max(rss_kb_series) - rss_kb_series[0]) if rss_kb_series else None,
        "deltaLastMinusFirstKb": (rss_kb_series[-1] - rss_kb_series[0]) if rss_kb_series else None,
    }

    e2e_le_100 = sum(1 for x in e2e_ms_vals if x <= 100.0)
    e2e_le_50 = sum(1 for x in e2e_ms_vals if x <= 50.0)
    tot_le_100 = sum(1 for x in total_ms_vals if x <= 100.0)
    tot_le_50 = sum(1 for x in total_ms_vals if x <= 50.0)
    first_e2e_le_100 = sum(1 for x in first_e2e_ms_vals if x <= 100.0)
    first_e2e_le_50 = sum(1 for x in first_e2e_ms_vals if x <= 50.0)

    tpl_total = tpl_hit_sum + tpl_cold_miss_sum
    r2_probe_total = r2_dirty_vals and sum(r2_dirty_vals) or 0

    reth_check = probe_reth_rpc(reth_rpc) if reth_rpc else None
    packing_0x16, slot_meta = compute_packing_0x16_summary(
        run_dir,
        live_profitable_frames,
        live_packing_by_key,
        live_log_packing_instrumented_frames,
        live_packing_by_slot_key=live_packing_by_slot_key,
    )
    checkpoints_summary = compute_checkpoints_jsonl_summary(run_dir)
    builder_receipts = {
        "available": builder_receipts_total > 0,
        "totalReceipts": builder_receipts_total,
        "accepted": builder_receipts_accepted,
        "rejected": builder_receipts_rejected,
        "error": builder_receipts_error,
        "acceptRatePct": pct(builder_receipts_accepted, builder_receipts_total),
        "elapsedMs": quantiles(builder_receipts_elapsed_ms),
        "byBuilder": {
            b_name: {
                "total": b_rec["total"],
                "accepted": b_rec["accepted"],
                "rejected": b_rec["rejected"],
                "error": b_rec["error"],
                "acceptRatePct": pct(b_rec["accepted"], b_rec["total"]),
                "elapsedMs": quantiles(b_rec["elapsed_ms"]),
            }
            for b_name, b_rec in sorted(builder_receipts_by_builder.items())
        },
    }

    # --- Hardened Audit Warnings & CheckpointAudit Summary (Non-Breaking, R1-R3 Discrepancy Closure) ---
    audit_warnings = []

    # 1. D14 Slot0 vs Slot1 & causal-telemetry-summary.json parity check
    causal_p4d = (
        causal_summary.get("profitabilityFourDim")
        if isinstance(causal_summary, dict) and isinstance(causal_summary.get("profitabilityFourDim"), dict)
        else None
    )
    causal_total_waves = parse_int(causal_p4d.get("profitableWaves")) if causal_p4d else None
    causal_state_stream_waves = None
    if causal_p4d and slot_meta["shadowStreams"]:
        c_by_st = causal_p4d.get("byStream") or {}
        c_by_st_lower = {str(k).strip().lower(): v for k, v in c_by_st.items() if isinstance(v, dict)}
        matched_sum = 0
        matched_any = False
        for s_name in slot_meta["shadowStreams"]:
            if s_name in c_by_st_lower:
                matched_sum += parse_int(c_by_st_lower[s_name].get("profitableWaves")) or 0
                matched_any = True
        if matched_any:
            causal_state_stream_waves = matched_sum
    elif causal_p4d and slot_meta["shadowTotalWaves"] > 0:
        causal_state_stream_waves = causal_total_waves

    d14_divergence_waves = (
        slot_meta["shadowTotalWaves"] - causal_state_stream_waves
        if (causal_state_stream_waves is not None and slot_meta["shadowSource"])
        else None
    )
    d14_parity_ok = (d14_divergence_waves is None) or (d14_divergence_waves <= 0)
    if d14_divergence_waves is not None and d14_divergence_waves > 0:
        audit_warnings.append(
            f"D14_PARITY_DIVERGENCE: shadow.jsonl has {slot_meta['shadowTotalWaves']} waves "
            f"(slot0={slot_meta['shadowSlot0Waves']}, slot1={slot_meta['shadowSlot1Waves']}) "
            f"vs causal-telemetry-summary.json state-stream={causal_state_stream_waves} "
            f"(dropped={d14_divergence_waves} waves)"
        )
    if live_log_maker_slot1_lines > 0 and slot_meta["shadowSource"] and slot_meta["shadowSlot1Waves"] == 0:
        audit_warnings.append(
            f"D14_SLOT1_MISSING_IN_SHADOW: live.log emitted {live_log_maker_slot1_lines} "
            "makerSlot=1 lines but state-stream-shadow.jsonl recorded 0 slot1 waves"
        )

    # 2. Packed 0x16 collapse check (>= 10 multi-slot waves or >= 10 instrumented waves with 0 packed_0x16)
    pk_waves = packing_0x16.get("packed0x16Waves")
    pk_net_share = packing_0x16.get("packedNetProfitSharePct")
    pk_total_waves = packing_0x16.get("totalProfitableWaves") or 0
    pk_collapse_detected = (
        bool(packing_0x16.get("available"))
        and pk_waves == 0
        and (slot_meta["multiSlotWavesCount"] >= 10 or (slot_meta["shadowSlot1Waves"] > 0 and pk_total_waves >= 10) or pk_total_waves >= 10)
    )
    if pk_collapse_detected:
        audit_warnings.append(
            f"PACKED_0X16_COLLAPSE: packed0x16Waves=0 across {pk_total_waves} waves "
            f"(slot0={slot_meta['shadowSlot0Waves']}, slot1={slot_meta['shadowSlot1Waves']}, "
            f"multiSlotWaves={slot_meta['multiSlotWavesCount']}, packed0x16NetShare={pk_net_share})"
        )

    # 3. High probe3AllRevSeatsSum check (> 1000 or > 2.0/r3a-frame)
    r3a_frames_denom = r3a_entered_frames_count if r3a_entered_frames_count > 0 else r3a_trials_gt0_frames_count
    probe3_per_r3a_frame = (
        round(float(probe3_all_rev_seats_sum) / float(r3a_frames_denom), 3)
        if r3a_frames_denom > 0
        else None
    )
    high_probe3_spike = (probe3_all_rev_seats_sum > 1000) or (
        probe3_per_r3a_frame is not None and probe3_per_r3a_frame > 2.0
    )
    if high_probe3_spike:
        audit_warnings.append(
            f"HIGH_PROBE3_ALL_REV_SEATS: probe3AllRevSeatsSum={probe3_all_rev_seats_sum} "
            f"({probe3_per_r3a_frame}/r3a-frame across {r3a_frames_denom} r3a frames; "
            "exceeds >1000 or >2.0/r3a-frame stale-L0 revert threshold)"
        )

    # 4. Builder HTTP receipt error & zero-accept visibility (e.g. mev-blocker http_error:400, rsync transport errors)
    http_4xx_5xx_total = 0
    zero_accept_builders = []
    builder_errors_detail = {}
    for b_name, b_rec in sorted(builder_receipts_by_builder.items()):
        http_4xx_5xx_total += b_rec["http_4xx_5xx"]
        if b_rec["total"] > 0 and b_rec["accepted"] == 0:
            zero_accept_builders.append(b_name)
        if b_rec["error"] > 0 or b_rec["http_4xx_5xx"] > 0 or (b_rec["total"] > 0 and b_rec["accepted"] == 0):
            err_info = {
                "total": b_rec["total"],
                "accepted": b_rec["accepted"],
                "rejected": b_rec["rejected"],
                "error": b_rec["error"],
                "http4xx5xx": b_rec["http_4xx_5xx"],
                "httpStatuses": dict(b_rec["http_statuses"].most_common()),
                "errorReasons": dict(b_rec["error_reasons"].most_common(10)),
            }
            builder_errors_detail[b_name] = err_info
            reasons_str = ", ".join(f"{k}({v})" for k, v in err_info["errorReasons"].items()) or "none"
            statuses_str = ", ".join(f"{k}:{v}" for k, v in err_info["httpStatuses"].items())
            audit_warnings.append(
                f"BUILDER_RECEIPT_ERROR: builder={b_name} total={b_rec['total']} "
                f"accepted={b_rec['accepted']} error={b_rec['error']} "
                f"httpStatuses=[{statuses_str}] errors=[{reasons_str}]"
            )

    # 5. D1 manifest hadGap visibility
    if isinstance(manifest, dict) and manifest.get("hadGap") is True:
        audit_warnings.append("MANIFEST_HAD_GAP: run-artifacts-manifest.json reports hadGap=true")

    checkpoint_audit = {
        **checkpoints_summary,
        "slotParity": {
            "shadowTotalWaves": slot_meta["shadowTotalWaves"],
            "shadowSlot0Waves": slot_meta["shadowSlot0Waves"],
            "shadowSlot1Waves": slot_meta["shadowSlot1Waves"],
            "shadowScaleDownWaves": slot_meta["shadowScaleDownWaves"],
            "shadowChunkedWaves": slot_meta["shadowChunkedWaves"],
            "multiSlotFramesCount": slot_meta["multiSlotFramesCount"],
            "multiSlotWavesCount": slot_meta["multiSlotWavesCount"],
            "liveLogMakerSlot1Lines": live_log_maker_slot1_lines,
            "liveLogScaleDownLines": live_log_scale_down_lines,
            "causalTotalWaves": causal_total_waves,
            "causalStateStreamWaves": causal_state_stream_waves,
            "d14DivergenceWaves": d14_divergence_waves,
            "d14ParityOk": d14_parity_ok,
        },
        "packing0x16": {
            "available": packing_0x16.get("available"),
            "totalProfitableWaves": pk_total_waves,
            "packed0x16Waves": pk_waves,
            "packed0x16Pct": packing_0x16.get("packed0x16Pct"),
            "packed0x16NetShare": pk_net_share,
            "slot0Packed0x16Waves": slot_meta["slot0Packed0x16Waves"],
            "slot0Packed0x16NetShare": slot_meta["slot0Packed0x16NetShare"],
            "slot1Packed0x16Waves": slot_meta["slot1Packed0x16Waves"],
            "slot1Packed0x16NetShare": slot_meta["slot1Packed0x16NetShare"],
            "collapseDetected": pk_collapse_detected,
        },
        "probe3AllRevSeats": {
            "sum": probe3_all_rev_seats_sum,
            "r3aEnteredFrames": r3a_frames_denom,
            "perR3aFrame": probe3_per_r3a_frame,
            "highSpikeDetected": high_probe3_spike,
        },
        "builderReceiptErrors": {
            "totalErrors": builder_receipts_error,
            "http4xx5xxCount": http_4xx_5xx_total,
            "zeroAcceptBuilders": zero_accept_builders,
            "byBuilder": builder_errors_detail,
        },
    }

    return {
        "schema": "live-smoke-7point-scorecard/v1",
        "runDir": os.path.abspath(run_dir),
        "blocksObserved": {
            "count": len(target_blocks_seen),
            "minTargetBlock": min(target_blocks_seen) if target_blocks_seen else None,
            "maxTargetBlock": max(target_blocks_seen) if target_blocks_seen else None,
        },
        "point1Cutover": {
            "cutoverSegmentsCount": len(cutover_segs["totalUs"]),
            "supersededCount": cutover_superseded,
            "segmentsUs": {k: quantiles(v) for k, v in cutover_segs.items()},
            "publicationObserverWallMs": quantiles(pub_observer_wall_ms),
        },
        "point2SchedulerContention": {
            "queueMs": quantiles(queue_ms_vals),
            "admWaitUs": quantiles(adm_wait_us_vals),
            "wkWaitUs": quantiles(wk_wait_us_vals),
            "syncWaitUs": quantiles(sync_wait_us_vals),
            "cancelWasteUsSum": sum(cancel_waste_us_vals),
            "cancelWasteUs": quantiles(cancel_waste_us_vals),
            "tierYieldSum": sum(tier_yield_vals),
            "preemptUs": quantiles(preempt_us_vals),
            "preemptedCount": preempted_count,
            "deadlineOrAbortedCount": deadline_or_aborted_count,
        },
        "point3RealR2": {
            "r2Ms": quantiles(r2_ms_vals),
            "r2CpuUs": quantiles(r2_cpu_us_vals),
            "r2CpuUsSum": sum(r2_cpu_us_vals),
            "r2Dirty": quantiles(r2_dirty_vals),
            "r2DirtySum": r2_probe_total,
            "r2CacheHitSum": r2_cache_hit_sum,
            "r2WitHitSum": r2_wit_hit_sum,
            "r2MissProbesSum": r2_miss_probes_sum,
            "r2ParseDiffUs": quantiles(r2_parse_diff_us_vals),
            "txOpenCntSum": sum(r2_tx_open_cnt_vals),
            "txOpenCnt": quantiles(r2_tx_open_cnt_vals),
            "txOpenUsSum": sum(r2_tx_open_us_vals),
            "txOpenUs": quantiles(r2_tx_open_us_vals),
        },
        "point4Enum": {
            "enumMs": quantiles(enum_ms_vals),
            "cycles": quantiles(cycles_vals),
            "cyclesSum": sum(cycles_vals),
            "closureFbCount": closure_fb_count,
            "closureFbRatePct": pct(closure_fb_count, valid_frames),
            "enumOverlayUs": quantiles(enum_ov_us_vals),
            "enumBaseDeepWaitUs": quantiles(enum_deep_wait_us_vals),
            "enumTimeoutCount": enum_timeout_count,
        },
        "point5TemplateCache": {
            "r3aBuildMs": quantiles(r3a_build_ms_vals),
            "tplHitSum": tpl_hit_sum,
            "tplColdMissSum": tpl_cold_miss_sum,
            "tplHitRatePct": pct(tpl_hit_sum, tpl_total),
            "tplBuildUs": quantiles(tpl_build_us_vals),
            "postCutoverColdMissFrames": post_cutover_cold_miss_frames,
            "postCutoverColdMissRatePct": pct(
                post_cutover_cold_miss_frames,
                causal_frames_count if causal_frames_count > 0 else valid_frames,
            ),
        },
        "point6R3a": {
            "r3aMs": quantiles(r3a_ms_vals),
            "r3aRustMs": quantiles(r3a_rust_ms_vals),
            "r3aCpuUs": quantiles(r3a_cpu_us_vals),
            "r3aCpuUsSum": sum(r3a_cpu_us_vals),
            "r3aTrials": quantiles(r3a_trials_vals),
            "r3aTrialsSum": sum(r3a_trials_vals),
            "allRevSeatsSum": all_rev_seats_sum,
            "probe3AllRevSeatsSum": probe3_all_rev_seats_sum,
            "full6AllRevSeatsSum": full6_all_rev_seats_sum,
            "r3aCancelTrialsSum": r3a_cancel_trials_sum,
            "r3aPreCancelCpuUsSum": sum(r3a_pre_cancel_cpu_us_vals),
            "r3aPreCancelCpuUs": quantiles(r3a_pre_cancel_cpu_us_vals),
            "r3aPostCancelCpuUsSum": sum(r3a_post_cancel_cpu_us_vals),
            "r3aPostCancelCpuUs": quantiles(r3a_post_cancel_cpu_us_vals),
            "sessReusedSum": sess_reused_sum,
            "r3aTxOpenCntSum": r3a_tx_open_cnt_sum,
            "r3aTxOpenUsSum": r3a_tx_open_us_sum,
        },
        "point7SettlementHealth": {
            "validFrames": valid_frames,
            "outcomeCounts": dict(sorted(outcome_counts.items())),
            "totalMs": quantiles(total_ms_vals),
            "e2eMs": quantiles(e2e_ms_vals),
            "e2eLe100msRatioPct": pct(e2e_le_100, len(e2e_ms_vals)),
            "e2eLe50msRatioPct": pct(e2e_le_50, len(e2e_ms_vals)),
            "totalLe100msRatioPct": pct(tot_le_100, len(total_ms_vals)),
            "totalLe50msRatioPct": pct(tot_le_50, len(total_ms_vals)),
            "cpuUs": quantiles(cpu_us_vals),
            "cpuUsSum": sum(cpu_us_vals),
            "settleUs": quantiles(settle_us_vals),
            "binaryGitSha": binary_git_sha,
            "readyManifestCommit": ready_manifest_commit,
            "rssKb": rss_summary,
            "profitabilityFourDim": profitability_four_dim,
            "rpcErrorCount": rpc_error_count,
            "unclassifiedCount": unclassified_count,
            "manifest": {
                "present": manifest is not None,
                "hadGap": manifest.get("hadGap") if isinstance(manifest, dict) else None,
                "stateStreamSegmentsCount": (
                    manifest.get("stateStreamSegments", {}).get("count")
                    if isinstance(manifest, dict)
                    else None
                ),
                "sqliteRowCount": (
                    manifest.get("flightRecorderSqlite", {}).get("rowCount")
                    if isinstance(manifest, dict)
                    else None
                ),
            },
            "rethRpcCheck": reth_check,
        },
        "firstEmit": {
            "firstE2eMs": quantiles(first_e2e_ms_vals),
            "firstE2eLe50msRatioPct": pct(first_e2e_le_50, len(first_e2e_ms_vals)),
            "firstE2eLe100msRatioPct": pct(first_e2e_le_100, len(first_e2e_ms_vals)),
            "firstWaveHopHistogram": {
                k: first_wave_hop_hist[k]
                for k in sorted(
                    first_wave_hop_hist.keys(),
                    key=lambda x: int(x[1:]) if x[1:].isdigit() else 99,
                )
            },
            "waveUpgradesSum": wave_upgrades_sum,
            "waveUpgradedFrames": wave_upgraded_frames,
            "preemptedAfterEmitSavedWins": preempted_after_emit_saved_wins,
        },
        "hopCompletion": {
            **finalize_hop_bucket(hop_overall),
            "byStream": {
                k: finalize_hop_bucket(hop_by_stream[k])
                for k in sorted(hop_by_stream.keys())
            },
        },
        "packing0x16": packing_0x16,
        "builderReceipts": builder_receipts,
        "checkpointAudit": checkpoint_audit,
        "auditWarnings": audit_warnings,
    }


def extract_delta_metrics(report: dict) -> dict:
    p1 = report.get("point1Cutover", {})
    p2 = report.get("point2SchedulerContention", {})
    p3 = report.get("point3RealR2", {})
    p4 = report.get("point4Enum", {})
    p5 = report.get("point5TemplateCache", {})
    p6 = report.get("point6R3a", {})
    p7 = report.get("point7SettlementHealth", {})
    p4d = p7.get("profitabilityFourDim", {})
    fe = report.get("firstEmit", {})
    hc = report.get("hopCompletion") or {}
    pk = report.get("packing0x16") or {}
    br = report.get("builderReceipts") or {}

    def hc_rate(sec_key: str, hop_key: str):
        sec = hc.get(sec_key)
        if not isinstance(sec, dict) or not sec.get("available"):
            return None
        return ((sec.get("hops") or {}).get(hop_key) or {}).get("ratePct")

    return {
        "cutoverTotalP50Us": p1.get("segmentsUs", {}).get("totalUs", {}).get("p50"),
        "pubObserverP50Ms": p1.get("publicationObserverWallMs", {}).get("p50"),
        "queueP50Ms": p2.get("queueMs", {}).get("p50"),
        "r2P50Ms": p3.get("r2Ms", {}).get("p50"),
        "r2P90Ms": p3.get("r2Ms", {}).get("p90"),
        "r2CpuUsSum": p3.get("r2CpuUsSum"),
        "enumP50Ms": p4.get("enumMs", {}).get("p50"),
        "tplHitRatePct": p5.get("tplHitRatePct"),
        "r3aP50Ms": p6.get("r3aMs", {}).get("p50"),
        "r3aP90Ms": p6.get("r3aMs", {}).get("p90"),
        "r3aCpuUsSum": p6.get("r3aCpuUsSum"),
        "probe3AllRevSeatsSum": p6.get("probe3AllRevSeatsSum"),
        "full6AllRevSeatsSum": p6.get("full6AllRevSeatsSum"),
        "r3aCancelTrialsSum": p6.get("r3aCancelTrialsSum"),
        "r3aPreCancelCpuUsSum": p6.get("r3aPreCancelCpuUsSum"),
        "r3aPostCancelCpuUsSum": p6.get("r3aPostCancelCpuUsSum"),
        "e2eP50Ms": p7.get("e2eMs", {}).get("p50"),
        "e2eP90Ms": p7.get("e2eMs", {}).get("p90"),
        "e2eLe100msRatioPct": p7.get("e2eLe100msRatioPct"),
        "e2eLe50msRatioPct": p7.get("e2eLe50msRatioPct"),
        "firstE2eP50Ms": fe.get("firstE2eMs", {}).get("p50"),
        "firstE2eP90Ms": fe.get("firstE2eMs", {}).get("p90"),
        "firstE2eLe50msRatioPct": fe.get("firstE2eLe50msRatioPct"),
        "firstE2eLe100msRatioPct": fe.get("firstE2eLe100msRatioPct"),
        "waveUpgradesSum": fe.get("waveUpgradesSum"),
        "preemptedAfterEmitSavedWins": fe.get("preemptedAfterEmitSavedWins"),
        "enumH6AllRatePct": hc_rate("enumAllFrames", "h6"),
        "enumH6ReachedRatePct": hc_rate("enumReached", "h6"),
        "r3aH3ReachedRatePct": hc_rate("r3aReached", "h3"),
        "r3aH6ReachedRatePct": hc_rate("r3aReached", "h6"),
        "profitableWaves": p4d.get("profitableWaves"),
        "logicalReplacementGroups": p4d.get("logicalReplacementGroups"),
        "profitableTargetBlocks": p4d.get("profitableTargetBlocks"),
        "uniqueRouteOpportunities": p4d.get("uniqueRouteOpportunities"),
        "packed0x16Waves": pk.get("packed0x16Waves"),
        "packed0x16Pct": pk.get("packed0x16Pct"),
        "packedNetProfitSharePct": pk.get("packedNetProfitSharePct"),
        "builderReceiptsTotal": br.get("totalReceipts"),
        "builderReceiptsAccepted": br.get("accepted"),
        "builderReceiptsRejected": br.get("rejected"),
        "builderReceiptsError": br.get("error"),
        "rpcErrorCount": p7.get("rpcErrorCount"),
        "unclassifiedCount": p7.get("unclassifiedCount"),
    }


def compute_baseline_delta(current: dict, baseline: dict) -> dict:
    cur_m = extract_delta_metrics(current)
    base_m = extract_delta_metrics(baseline)
    out = {}
    for k, cur_v in cur_m.items():
        base_v = base_m.get(k)
        delta = None
        if isinstance(cur_v, (int, float)) and isinstance(base_v, (int, float)):
            delta = round(cur_v - base_v, 3)
        out[k] = {"baseline": base_v, "current": cur_v, "delta": delta}
    return out


def fmt_q(q: dict, unit: str = "") -> str:
    if not q or q.get("count", 0) == 0:
        return "n=0"
    return f"n={q['count']} p50={q['p50']}{unit} p90={q['p90']}{unit} max={q['max']}{unit}"


def fmt_hop_rates(section: dict | None) -> str:
    if not isinstance(section, dict) or not section.get("available"):
        return "n/a"
    denom = section.get("denominator") or 0
    hops = section.get("hops") or {}
    if denom == 0:
        return " ".join(f"h{h}=n/a(0/0)" for h in HOP_LEVELS)
    parts = []
    for h in HOP_LEVELS:
        entry = hops.get(f"h{h}") or {}
        cnt = entry.get("count")
        rate = entry.get("ratePct")
        if cnt is None or rate is None:
            parts.append(f"h{h}=n/a")
        else:
            parts.append(f"h{h}={rate:.2f}%({cnt}/{denom})")
    return " ".join(parts)


def print_hop_bucket(bucket: dict, indent: str) -> None:
    vf = bucket.get("validFrames", 0)
    enum_sec = bucket.get("enumAllFrames") or {}
    enum_reached_sec = bucket.get("enumReached") or {}
    r3a_sec = bucket.get("r3aAllFrames") or {}
    r3a_reached_sec = bucket.get("r3aReached") or {}
    reached_enum_lbl = (
        str(bucket.get("reachedEnumFrames", 0))
        if enum_reached_sec.get("available")
        else "n/a"
    )
    reached_r3a_lbl = (
        str(bucket.get("reachedR3aFrames", 0))
        if r3a_reached_sec.get("available")
        else "n/a"
    )
    print(f"{indent}Enum (all validFrames={vf}): {fmt_hop_rates(enum_sec)}")
    print(
        f"{indent}Enum (reachedEnum={reached_enum_lbl}, excl. cancelled_in_r2): "
        f"{fmt_hop_rates(enum_reached_sec)}"
    )
    print(f"{indent}R3a  (all validFrames={vf}): {fmt_hop_rates(r3a_sec)}")
    print(
        f"{indent}R3a  (reachedR3a={reached_r3a_lbl}, r3aEntered==1): "
        f"{fmt_hop_rates(r3a_reached_sec)}"
    )


def print_scorecard(report: dict, delta: dict | None, violations: list) -> None:
    b = report["blocksObserved"]
    p1 = report["point1Cutover"]
    p2 = report["point2SchedulerContention"]
    p3 = report["point3RealR2"]
    p4 = report["point4Enum"]
    p5 = report["point5TemplateCache"]
    p6 = report["point6R3a"]
    p7 = report["point7SettlementHealth"]
    prof = p7["profitabilityFourDim"]

    print("=== C12.1 Live Smoke 7-Point Causal Scorecard ===")
    print(
        f"runDir: {report['runDir']} | validFrames={p7['validFrames']} "
        f"| targetBlocks={b['count']} ({b['minTargetBlock']}..{b['maxTargetBlock']})"
    )
    print(
        f"identity: binaryGitSha={p7['binaryGitSha'] or 'none'} "
        f"readyManifestCommit={p7['readyManifestCommit'] or 'none'}"
    )
    print("")

    print("[1] Cutover (7-segment + publication-observer)")
    print(
        f"    segments={p1['cutoverSegmentsCount']} superseded={p1['supersededCount']} "
        f"| pubObserverWallMs: {fmt_q(p1['publicationObserverWallMs'], 'ms')}"
    )
    for seg_name in (
        "mdbxWaitUs",
        "getLogsUs",
        "l0PriceUs",
        "enumTableUs",
        "probeRefreshUs",
        "publishUs",
        "totalUs",
    ):
        q = p1["segmentsUs"][seg_name]
        if q["count"] > 0:
            print(f"    {seg_name:14s}: {fmt_q(q, 'us')}")

    print("[2] Scheduler & Contention")
    print(f"    queueMs       : {fmt_q(p2['queueMs'], 'ms')}")
    print(f"    admWaitUs     : {fmt_q(p2['admWaitUs'], 'us')} | wkWaitUs: {fmt_q(p2['wkWaitUs'], 'us')}")
    print(
        f"    cancelWasteUs : sum={p2['cancelWasteUsSum']}us ({fmt_q(p2['cancelWasteUs'], 'us')}) "
        f"| tierYieldSum={p2['tierYieldSum']} | preempted={p2['preemptedCount']} aborted={p2['deadlineOrAbortedCount']}"
    )

    print("[3] Real R2")
    print(
        f"    r2WallMs      : {fmt_q(p3['r2Ms'], 'ms')} | r2CpuUs: sum={p3['r2CpuUsSum']}us ({fmt_q(p3['r2CpuUs'], 'us')})"
    )
    print(
        f"    r2Dirty       : sum={p3['r2DirtySum']} ({fmt_q(p3['r2Dirty'])}) "
        f"| cacheHit={p3['r2CacheHitSum']} witHit={p3['r2WitHitSum']} missProbes={p3['r2MissProbesSum']}"
    )
    print(
        f"    txOpen        : cntSum={p3['txOpenCntSum']} usSum={p3['txOpenUsSum']}us ({fmt_q(p3['txOpenUs'], 'us')})"
    )

    print("[4] Enum")
    print(
        f"    enumMs        : {fmt_q(p4['enumMs'], 'ms')} | cycles: sum={p4['cyclesSum']} ({fmt_q(p4['cycles'])})"
    )
    print(
        f"    closureFb     : {p4['closureFbCount']} ({p4['closureFbRatePct']}%) | enumTimeouts={p4['enumTimeoutCount']}"
    )

    print("[5] Template Cache")
    print(
        f"    r3aBuildMs    : {fmt_q(p5['r3aBuildMs'], 'ms')} | tplHit={p5['tplHitSum']} "
        f"tplColdMiss={p5['tplColdMissSum']} hitRate={p5['tplHitRatePct']}%"
    )
    print(
        f"    postCutoverCM : frames={p5['postCutoverColdMissFrames']} rate={p5['postCutoverColdMissRatePct']}%"
    )

    print("[6] R3a")
    print(
        f"    r3aWallMs     : {fmt_q(p6['r3aMs'], 'ms')} | r3aCpuUs: sum={p6['r3aCpuUsSum']}us ({fmt_q(p6['r3aCpuUs'], 'us')})"
    )
    print(
        f"    trials        : sum={p6['r3aTrialsSum']} ({fmt_q(p6['r3aTrials'])}) "
        f"| allRevSeats={p6['allRevSeatsSum']} (probe3={p6.get('probe3AllRevSeatsSum', 0)} full6={p6.get('full6AllRevSeatsSum', 0)}) "
        f"sessReused={p6['sessReusedSum']}"
    )
    print(
        f"    cancelObs     : r3aCancelTrials={p6.get('r3aCancelTrialsSum', 0)} "
        f"| preCancelCpuUs={p6.get('r3aPreCancelCpuUsSum', 0)}us "
        f"postCancelCpuUs={p6.get('r3aPostCancelCpuUsSum', 0)}us"
    )

    print("[7] Settlement & Health")
    print(
        f"    totalMs       : {fmt_q(p7['totalMs'], 'ms')} | e2eMs: {fmt_q(p7['e2eMs'], 'ms')}"
    )
    print(
        f"    e2eSLO        : <=100ms={p7['e2eLe100msRatioPct']}% <=50ms={p7['e2eLe50msRatioPct']}% "
        f"| rssKb: first={p7['rssKb']['firstKb']} max={p7['rssKb']['maxKb']} growth={p7['rssKb']['growthMaxMinusFirstKb']}KiB"
    )
    print(
        f"    profit4Dim    : waves={prof.get('profitableWaves', 0)} "
        f"groups={prof.get('logicalReplacementGroups', 0)} "
        f"blocks={prof.get('profitableTargetBlocks', 0)} "
        f"uniqueRoutes={prof.get('uniqueRouteOpportunities', 0)}"
    )
    by_stream = prof.get("byStream") or {}
    for st in sorted(by_stream.keys()):
        c = by_stream[st]
        print(
            f"      stream={st:12s} waves={c.get('profitableWaves', 0)} "
            f"groups={c.get('logicalReplacementGroups', 0)} "
            f"blocks={c.get('profitableTargetBlocks', 0)} "
            f"uniqueRoutes={c.get('uniqueRouteOpportunities', 0)}"
        )
    print(
        f"    health        : rpc_error={p7['rpcErrorCount']} unclassified={p7['unclassifiedCount']} "
        f"manifestPresent={p7['manifest']['present']} hadGap={p7['manifest']['hadGap']}"
    )
    if p7["rethRpcCheck"] is not None:
        rc = p7["rethRpcCheck"]
        print(
            f"    rethRpc       : reachable={rc['reachable']} headBlock={rc['headBlock']} err={rc['error']}"
        )

    fe = report.get("firstEmit") or {}
    hop_hist = fe.get("firstWaveHopHistogram") or {}
    hop_hist_str = (
        " ".join(f"{k}={v}" for k, v in hop_hist.items()) if hop_hist else "none"
    )
    print("[FirstEmit] Per-Hop Streaming & Monotonic Upgrades")
    print(
        f"    firstE2eMs    : {fmt_q(fe.get('firstE2eMs'), 'ms')} "
        f"| <=50ms={fe.get('firstE2eLe50msRatioPct')}% <=100ms={fe.get('firstE2eLe100msRatioPct')}%"
    )
    print(
        f"    firstWaveHop  : {hop_hist_str} "
        f"| waveUpgrades={fe.get('waveUpgradesSum', 0)} (frames={fe.get('waveUpgradedFrames', 0)}) "
        f"| preemptedAfterEmit={fe.get('preemptedAfterEmitSavedWins', 0)}"
    )

    hc = report.get("hopCompletion") or {}
    print("[HopCompletion] Per-Hop Completion Rates (Enum vs R3a)")
    if hc:
        print_hop_bucket(hc, "    ")
        hc_by_stream = hc.get("byStream") or {}
        if len(hc_by_stream) > 1 and hc.get("available"):
            for st in sorted(hc_by_stream.keys()):
                print(f"      stream={st}")
                print_hop_bucket(hc_by_stream[st], "        ")
    else:
        print("    n/a")

    pk = report.get("packing0x16") or {}
    print("[Packing0x16] Multi-Cycle Packing & Shadow Gas Clarity")
    if pk:
        tot_w = pk.get("totalProfitableWaves", 0)
        if pk.get("available"):
            s_w = pk.get("singleCycleWaves", 0)
            s_p = fmt_pct(pk.get("singleCyclePct"))
            p_w = pk.get("packed0x16Waves", 0)
            p_p = fmt_pct(pk.get("packed0x16Pct"))
            uninst = pk.get("uninstrumentedWaves", 0)
            uninst_suffix = f" | uninstrumented={uninst}" if uninst else ""
            print(
                f"    waves         : total={tot_w} | single={s_w} ({s_p}) "
                f"| packed0x16={p_w} ({p_p}){uninst_suffix}"
            )
            pc_hist = pk.get("packedCyclesHistogram") or {}
            pc_hist_str = (
                " ".join(
                    f"{k}={pc_hist[k]}"
                    for k in sorted(pc_hist.keys(), key=lambda x: int(x) if x.isdigit() else 999)
                )
                if pc_hist
                else "none"
            )
            print(f"    packedCycles  : {pc_hist_str}")
            if pk.get("hasNetProfitData"):
                print(
                    f"    netProfitShare: packed={fmt_pct(pk.get('packedNetProfitSharePct'))} "
                    f"(packedWei={pk.get('packedNetProfitWei')} / totalWei={pk.get('totalNetProfitWei')})"
                )
            else:
                print("    netProfitShare: n/a (no shadow netProfitWei)")
        else:
            print(
                f"    waves         : total={tot_w} | single=n/a | packed0x16=n/a "
                "(legacy: no packedCycles/winnerKind fields)"
            )
            print("    packedCycles  : n/a")
            if pk.get("hasNetProfitData"):
                print(f"    netProfitShare: n/a (totalWei={pk.get('totalNetProfitWei')})")
            else:
                print("    netProfitShare: n/a")
        gu_q = pk.get("shadowGasUsed") or {}
        gl_q = pk.get("shadowGasLimit") or {}
        gl_str = fmt_q(gl_q) if gl_q.get("count", 0) > 0 else "n=0 (legacy)"
        print(f"    shadowGas     : gasUsed: {fmt_q(gu_q)} | gasLimit: {gl_str}")
    else:
        print("    n/a")

    br = report.get("builderReceipts") or {}
    print("[BuilderReceipts] Real HTTP Builder Receipts")
    if br and br.get("available"):
        print(
            f"    total         : receipts={br.get('totalReceipts', 0)} "
            f"| accepted={br.get('accepted', 0)} ({fmt_pct(br.get('acceptRatePct'))}) "
            f"rejected={br.get('rejected', 0)} error={br.get('error', 0)} "
            f"| elapsedMs: {fmt_q(br.get('elapsedMs'), 'ms')}"
        )
        by_builder = br.get("byBuilder") or {}
        for b_name in sorted(by_builder.keys()):
            b_rec = by_builder[b_name]
            print(
                f"      builder={b_name:14s} total={b_rec.get('total', 0)} "
                f"accepted={b_rec.get('accepted', 0)} ({fmt_pct(b_rec.get('acceptRatePct'))}) "
                f"rejected={b_rec.get('rejected', 0)} error={b_rec.get('error', 0)} "
                f"| elapsedMs: {fmt_q(b_rec.get('elapsedMs'), 'ms')}"
            )
    else:
        print("    no_builder_receipts (dry-run or legacy)")

    ca = report.get("checkpointAudit") or {}
    if ca:
        print("[CheckpointAudit] Slot Parity (D14), 0x16 Collapse, AllRev Spike & Checkpoints")
        sp = ca.get("slotParity") or {}
        print(
            f"    slotParity    : shadowTotal={sp.get('shadowTotalWaves', 0)} "
            f"(slot0={sp.get('shadowSlot0Waves', 0)}, slot1={sp.get('shadowSlot1Waves', 0)}, "
            f"multiSlotFrames={sp.get('multiSlotFramesCount', 0)}, liveSlot1Lines={sp.get('liveLogMakerSlot1Lines', 0)}) "
            f"| causalStateStream={sp.get('causalStateStreamWaves')} "
            f"| d14Divergence={sp.get('d14DivergenceWaves')} parityOk={sp.get('d14ParityOk')}"
        )
        cpk = ca.get("packing0x16") or {}
        print(
            f"    packed0x16    : waves={cpk.get('packed0x16Waves')}/{cpk.get('totalProfitableWaves', 0)} "
            f"netShare={fmt_pct(cpk.get('packed0x16NetShare'))} "
            f"| slot0={cpk.get('slot0Packed0x16Waves')} ({fmt_pct(cpk.get('slot0Packed0x16NetShare'))}) "
            f"slot1={cpk.get('slot1Packed0x16Waves')} ({fmt_pct(cpk.get('slot1Packed0x16NetShare'))}) "
            f"| collapse={cpk.get('collapseDetected')}"
        )
        p3a = ca.get("probe3AllRevSeats") or {}
        print(
            f"    probe3AllRev  : sum={p3a.get('sum', 0)} perR3aFrame={p3a.get('perR3aFrame')} "
            f"(r3aFrames={p3a.get('r3aEnteredFrames', 0)}) | highSpike={p3a.get('highSpikeDetected')}"
        )
        berr = ca.get("builderReceiptErrors") or {}
        print(
            f"    builderErrors : totalErrors={berr.get('totalErrors', 0)} "
            f"http4xx5xx={berr.get('http4xx5xxCount', 0)} "
            f"zeroAcceptBuilders={berr.get('zeroAcceptBuilders') or []}"
        )
        if ca.get("checkpointsJsonlPresent"):
            by_k = ca.get("checkpointsByKind") or {}
            k_str = " ".join(f"{k}={v}" for k, v in by_k.items()) or "none"
            print(
                f"    checkpoints   : present=True total={ca.get('checkpointsTotal', 0)} "
                f"invalid={ca.get('checkpointsInvalidLines', 0)} | byKind: {k_str}"
            )
        else:
            print("    checkpoints   : present=False (legacy run; use scripts/checkpoint-audit.py fallback)")

    warnings = report.get("auditWarnings") or []
    if warnings:
        print(f"[AuditWarnings] Non-Fatal Discrepancy Warnings ({len(warnings)})")
        for w in warnings:
            print(f"    ! {w}")

    if delta is not None:
        print("")
        print("=== Baseline Delta (current - baseline) ===")
        for k, vals in delta.items():
            if vals["baseline"] is not None or vals["current"] is not None:
                print(
                    f"    {k:26s}: base={vals['baseline']} cur={vals['current']} delta={vals['delta']}"
                )

    print("")
    if violations:
        print("HEALTH VERDICT: FAIL")
        for v in violations:
            print(f"  - {v}")
    else:
        print("HEALTH VERDICT: PASS")
        if warnings:
            print(f"AUDIT WARNINGS: {len(warnings)} (non-fatal; inspect [AuditWarnings] above)")


def main() -> int:
    parser = argparse.ArgumentParser(description="C12.1 Live Smoke 7-Point Auto-Scorer")
    parser.add_argument("run_dir", help="Run directory containing live.log and artifacts")
    parser.add_argument("--baseline-report", dest="baseline_report", default=None)
    parser.add_argument("--reth-rpc", dest="reth_rpc", default=None)
    parser.add_argument("--json-out", dest="json_out", default=None)
    parser.add_argument("--expected-git-sha", dest="expected_git_sha", default=None)
    args = parser.parse_args()

    if not os.path.isdir(args.run_dir):
        print(f"ERROR: run_dir does not exist: {args.run_dir}", file=sys.stderr)
        return 1

    report = score_run_dir(args.run_dir, args.reth_rpc)

    delta = None
    if args.baseline_report:
        with open(args.baseline_report, "r", encoding="utf-8") as fh:
            baseline = json.load(fh)
        delta = compute_baseline_delta(report, baseline)
        report["baselineDelta"] = delta
        base_pk = (baseline.get("packing0x16") or {}) if isinstance(baseline, dict) else {}
        cur_pk = report.get("packing0x16") or {}
        base_pk_waves = base_pk.get("packed0x16Waves")
        base_pk_pct = base_pk.get("packed0x16Pct")
        cur_pk_pct = cur_pk.get("packed0x16Pct")
        if (
            isinstance(base_pk_waves, int)
            and base_pk_waves >= 10
            and isinstance(base_pk_pct, (int, float))
            and base_pk_pct > 0
            and isinstance(cur_pk_pct, (int, float))
            and cur_pk_pct < (base_pk_pct * 0.2)
        ):
            report["auditWarnings"].append(
                f"PACKED_0X16_BASELINE_COLLAPSE: packed0x16Pct dropped >80% relative to baseline "
                f"({base_pk_pct:.2f}% -> {cur_pk_pct:.2f}%)"
            )

    violations = []
    p7 = report["point7SettlementHealth"]
    if p7["validFrames"] == 0:
        violations.append("validFrames == 0 (no valid [searcher/state-stream] frames parsed)")
    if p7["unclassifiedCount"] > 0:
        violations.append(f"unclassifiedCount == {p7['unclassifiedCount']} (> 0)")
    if args.expected_git_sha:
        expected = args.expected_git_sha.strip().lower()
        actual = (p7.get("binaryGitSha") or "").strip().lower()
        if not actual or (actual != expected and not actual.startswith(expected) and not expected.startswith(actual)):
            violations.append(
                f"binaryGitSha mismatch: expected '{args.expected_git_sha}' actual '{p7.get('binaryGitSha')}'"
            )

    report["hardHealthViolations"] = violations
    report["healthPass"] = len(violations) == 0

    if args.json_out:
        out_dir = os.path.dirname(os.path.abspath(args.json_out))
        if out_dir:
            os.makedirs(out_dir, exist_ok=True)
        with open(args.json_out, "w", encoding="utf-8") as fh:
            json.dump(report, fh, indent=2, sort_keys=False)
            fh.write("\n")

    print_scorecard(report, delta, violations)
    return 1 if violations else 0


if __name__ == "__main__":
    sys.exit(main())
PYEOF
