#!/usr/bin/env python3
"""
Unified Run Comparison & Competitor Alignment Tool (`scripts/compare_runs.py`).

Pure Python 3 standard library ONLY (reusing `scripts/reth_exporter.py`,
`scripts/competitor_classifier.py`, and `scripts/checkpoint-audit.py`).

Supports two modes:
  1. Two-Run A/B Comparison (`--old <run_dir_a> --new <run_dir_b>`):
     - Strictly aligns frames/waves by `(block_number, source, stream_name, seq, maker_slot)`,
       with `(block_number, source, victim_tx_hash, maker_slot)` fallback for victim sources
       without stable `seq`.
     - HARD FAILS (exit code != 0) if `matched_frames == 0` between `--old` and `--new`.
     - Aligns BOTH runs against cached per-block on-chain competitors (`competitor-block/v1`)
       using order-independent canonical pool sets (`<pool_address>:<pool_id>` preserved for
       UniV4/Balancer singletons!) and `(block_number, victim_tx_hash)` for `U_victim`.
     - Optional `--with-cp6` runs deployed BotVM v5 witness ONLY on blocks where `--new`
       claims to beat the on-chain competitor's `builder_pay_wei`.
  2. Single-Run vs Competitor Summary (`--run <run_dir>`):
     - Emits the compact per-block competitor alignment table (`caught / missed / bid_gap_wei`,
       victim vs PropAMM breakdown, optional `--with-cp6` on claimed wins) for any live,
       `wall-1x`, or `deterministic` run.

Reads ONLY new-format `checkpoints.jsonl` (+ optional companion `state-stream-shadow.jsonl`,
`live.log`, `stdout.log` metadata). ZERO legacy log adapters, ZERO auto-attribution engines.

Outputs compact durable artifacts (few KB) into `--out-dir`:
  - `per_block_summary.csv`
  - `per_block_summary.md`
  - `compare_report.json`
"""

import argparse
import csv
import importlib.util
import json
import os
import sys
import time
from collections import Counter, defaultdict
from datetime import datetime, timezone
from typing import Any, Dict, FrozenSet, List, Optional, Sequence, Set, Tuple

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

import competitor_classifier  # noqa: E402
import reth_exporter  # noqa: E402

SCHEMA_VERSION = "compare-runs-report/v1"

VICTIM_SOURCES: FrozenSet[str] = frozenset(
    ("public-mempool", "mev-share", "servo", "mev-blocker")
)

AB_CSV_COLUMNS: Tuple[str, ...] = (
    "block_number",
    "builder",
    "onchain_arbs_total",
    "onchain_victim",
    "onchain_propamm",
    "onchain_public",
    "old_matched_arbs",
    "new_matched_arbs",
    "gained_vs_old",
    "lost_vs_old",
    "new_beats_competitor",
    "still_losing_to_competitor",
    "best_bid_gap_wei",
    "cp6_verdict",
)

SINGLE_CSV_COLUMNS: Tuple[str, ...] = (
    "block_number",
    "builder",
    "onchain_arbs_total",
    "onchain_victim",
    "onchain_propamm",
    "onchain_public",
    "caught",
    "missed",
    "caught_victim",
    "caught_propamm",
    "caught_public",
    "beats_competitor",
    "still_losing_to_competitor",
    "best_bid_gap_wei",
    "cp6_verdict",
)


class ZeroMatchedFramesError(ValueError):
    """Raised when 0 frames align between --old and --new (hard fail)."""


_CHECKPOINT_AUDIT_MOD: Optional[Any] = None


def get_checkpoint_audit_module() -> Any:
    """Loads `scripts/checkpoint-audit.py` cleanly as a cached Python module."""
    global _CHECKPOINT_AUDIT_MOD
    if _CHECKPOINT_AUDIT_MOD is None:
        mod_path = os.path.join(SCRIPTS_DIR, "checkpoint-audit.py")
        spec = importlib.util.spec_from_file_location("checkpoint_audit", mod_path)
        if spec is None or spec.loader is None:
            raise ImportError(f"Failed to load module spec from {mod_path}")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _CHECKPOINT_AUDIT_MOD = mod
    return _CHECKPOINT_AUDIT_MOD


# ---------------------------------------------------------------------------
# Run Artifact Loader (strictly `checkpoints.jsonl` + optional standard outputs)
# ---------------------------------------------------------------------------
def _read_shadow_enrichment(
    run_dir: str,
    block_filter: Optional[Set[int]] = None,
) -> Dict[Tuple[int, str, int, str], Dict[str, Any]]:
    """
    Reads optional `state-stream-shadow.jsonl` to enrich matching CP-4/CP-5 waves
    with `arbTxHash`, `netProfitWei`, `coinbaseBidWei`, `grossProfitWeth`, `gasUsed`,
    `evalMs`, etc. Never creates synthetic checkpoints.
    """
    cpa = get_checkpoint_audit_module()
    shadow_path = os.path.join(run_dir, "state-stream-shadow.jsonl")
    out: Dict[Tuple[int, str, int, str], Dict[str, Any]] = {}
    if not os.path.isfile(shadow_path):
        return out
    with open(shadow_path, "r", encoding="utf-8", errors="replace") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(obj, dict):
                continue
            bn = cpa.parse_int(obj.get("targetBlock")) or 0
            if bn <= 0 or (block_filter and bn not in block_filter):
                continue
            stream_name = str(obj.get("streamName") or "state-stream")
            seq = cpa.parse_int(obj.get("snapshotSeq"))
            if seq is None:
                continue
            slot = cpa.normalize_maker_slot(
                None,
                bundle_mode=str(obj.get("bundleMode") or ""),
                replacement_uuid=str(obj.get("replacementUuid") or ""),
            )
            key = (bn, stream_name, seq, slot)
            bid = cpa.parse_int(obj.get("coinbaseBidWei"))
            prev = out.get(key)
            if prev is None or (bid or 0) >= (prev.get("sim_coinbase_bid_wei") or 0):
                out[key] = {
                    "arb_tx_hash": (str(obj.get("arbTxHash")).lower() if obj.get("arbTxHash") else None),
                    "sim_gross_wei": cpa.parse_int(obj.get("grossProfitWeth") or obj.get("grossProfitRaw")),
                    "sim_base_gas_wei": cpa.parse_int(obj.get("baseGasCostWei")),
                    "sim_coinbase_bid_wei": bid,
                    "sim_net_wei": cpa.parse_int(obj.get("netProfitWei")),
                    "sim_gas_used": cpa.parse_int(obj.get("gasUsed")),
                    "winner_kind": obj.get("winnerKind"),
                    "packed_cycles": cpa.parse_int(obj.get("packedCycles")),
                    "target_builders": obj.get("builders") if isinstance(obj.get("builders"), list) else [],
                    "replacement_uuid": obj.get("replacementUuid"),
                    "accepted": obj.get("accepted"),
                    "eval_ms": cpa.parse_float(obj.get("evalMs")),
                }
    return out


def _read_log_metadata(run_dir: str) -> Dict[str, Any]:
    """Extracts lightweight observational metadata from optional `live.log` / `stdout.log`."""
    cpa = get_checkpoint_audit_module()
    meta: Dict[str, Any] = {
        "hasLiveLog": False,
        "hasStdoutLog": False,
        "binaryGitSha": None,
        "runMode": None,
        "perf": {
            "evaluatedFrames": 0,
            "preemptedCount": 0,
            "preemptedRatePct": None,
            "e2eP50Ms": None,
            "e2eP90Ms": None,
        },
    }
    e2e_ms_vals: List[float] = []
    evaluated_frames = 0
    preempted_count = 0
    score_json = os.path.join(run_dir, "live-smoke-score.json")
    if os.path.isfile(score_json):
        try:
            sc = json.load(open(score_json, "r", encoding="utf-8"))
            p2 = sc.get("point2SchedulerContention") or {}
            p7 = sc.get("point7SettlementHealth") or {}
            e2e = p7.get("e2eMs") or {}
            vf = int(p7.get("validFrames") or 0)
            pr = int(p2.get("preemptedCount") or 0)
            meta["perf"] = {
                "evaluatedFrames": vf,
                "preemptedCount": pr,
                "preemptedRatePct": round(pr * 100.0 / vf, 2) if vf > 0 else None,
                "e2eP50Ms": e2e.get("p50"),
                "e2eP90Ms": e2e.get("p90"),
            }
        except Exception:
            pass
    for fname, flag in (("live.log", "hasLiveLog"), ("stdout.log", "hasStdoutLog")):
        fpath = os.path.join(run_dir, fname)
        if not os.path.isfile(fpath):
            continue
        meta[flag] = True
        with open(fpath, "r", encoding="utf-8", errors="replace") as fh:
            for raw_line in fh:
                line = raw_line.strip()
                if "[searcher/binary-identity]" in line and not meta["binaryGitSha"]:
                    kv = cpa.parse_kv(line)
                    if kv.get("binaryGitSha"):
                        meta["binaryGitSha"] = kv["binaryGitSha"]
                elif (
                    "[searcher/bootstrap]" in line or "[searcher/live-broadcast-safety]" in line
                ) and not meta["runMode"]:
                    low = line.lower()
                    if "dry_run=true" in low or "mode=dry-run" in low or "mode=dryrun" in low:
                        meta["runMode"] = "dryrun"
                    elif "broadcast=true" in low or "mode=live" in low:
                        meta["runMode"] = "live"
                elif "[searcher/state-stream]" in line:
                    kv = cpa.parse_kv(line)
                    if kv.get("outcome") is not None:
                        evaluated_frames += 1
                        if kv.get("outcome") == "preempted":
                            preempted_count += 1
                    e2e_us = cpa.parse_int(kv.get("e2eUs"))
                    if e2e_us is not None:
                        e2e_ms_vals.append(e2e_us / 1000.0)
                    else:
                        e2e_ms = cpa.parse_float(kv.get("e2eMs"))
                        if e2e_ms is not None:
                            e2e_ms_vals.append(e2e_ms)
    if meta["perf"]["evaluatedFrames"] == 0 and evaluated_frames > 0:
        e2e_ms_vals.sort()
        def _pct(vals: List[float], q: float) -> Optional[float]:
            if not vals:
                return None
            idx = max(0, min(len(vals) - 1, int(-(-len(vals) * q // 1)) - 1))
            return round(vals[idx], 3)
        meta["perf"] = {
            "evaluatedFrames": evaluated_frames,
            "preemptedCount": preempted_count,
            "preemptedRatePct": round(preempted_count * 100.0 / evaluated_frames, 2),
            "e2eP50Ms": _pct(e2e_ms_vals, 0.50),
            "e2eP90Ms": _pct(e2e_ms_vals, 0.90),
        }
    return meta


def _is_packed_wave(winner_kind: Optional[str], packed_cycles: Optional[int]) -> bool:
    wk = str(winner_kind or "").lower()
    return (packed_cycles is not None and packed_cycles >= 2) or ("packed" in wk or "0x16" in wk)


def load_run_artifacts(
    run_dir: str,
    block_filter: Optional[Set[int]] = None,
) -> Dict[str, Any]:
    """
    Loads a run directory strictly from `checkpoints.jsonl` (+ optional companion
    `state-stream-shadow.jsonl`, `live.log`, `stdout.log`) and materializes unique
    per-evaluation frames keyed by `(block_number, source, stream_name, seq, maker_slot)`
    (or `(block_number, source, victim_tx_hash, maker_slot)` when `seq` is absent).
    """
    cpa = get_checkpoint_audit_module()
    abs_dir = os.path.abspath(run_dir)
    cp_data = cpa.load_checkpoints_strict(abs_dir, block_filter=block_filter)
    shadow_map = _read_shadow_enrichment(abs_dir, block_filter=block_filter)
    log_meta = _read_log_metadata(abs_dir)

    records: List[Dict[str, Any]] = cp_data["records"]

    # Group CP-1..CP-5 records into materialized frames
    frames_by_key: Dict[Tuple[Any, ...], Dict[str, Any]] = {}
    blocks_seen: Set[int] = set()

    for idx, r in enumerate(records):
        bn = r.get("block_number") or 0
        if bn > 0:
            blocks_seen.add(bn)
        src = r["source"]
        stream = r["stream_name"]
        seq = r.get("seq")
        slot = r.get("maker_slot") or "slot0"
        vhash = r.get("victim_tx_hash")

        if seq is not None:
            internal_key: Tuple[Any, ...] = ("seq", bn, src, stream, seq, slot)
        elif vhash:
            internal_key = ("victim", bn, src, vhash, slot)
        else:
            ru = r.get("replacement_uuid") or f"anon:{idx}"
            internal_key = ("anon", bn, src, stream, ru, slot)

        frame = frames_by_key.get(internal_key)
        if frame is None:
            frame = {
                "internal_key": internal_key,
                "block_number": bn,
                "source": src,
                "stream_name": stream,
                "seq": seq,
                "maker_slot": slot,
                "victim_tx_hash": vhash,
                "ts_ms": r.get("ts_ms"),
                "slot_offset_ms": r.get("slot_offset_ms"),
                "seen": False,
                "quoted": False,
                "enumerated": False,
                "cp4_seen": False,
                "cp4_settled": False,
                "cp5_submitted": False,
                "has_wave": False,
                "canonical_pools": [],
                "pool_set": frozenset(),
                "sim_gross_wei": None,
                "sim_base_gas_wei": None,
                "sim_coinbase_bid_wei": None,
                "sim_net_wei": None,
                "sim_gas_used": None,
                "winner_kind": None,
                "packed_cycles": None,
                "is_packed": False,
                "packed_makers": [],
                "fail_or_revert_reason": None,
                "calldata_hex": None,
                "arb_tx_hash": None,
                "target_builders": [],
                "overwritten_by": None,
                "replacement_uuid": None,
                "builder_accepted": None,
                "http_status": None,
                "builder_error": None,
                "checkpoints_present": set(),
            }
            frames_by_key[internal_key] = frame

        cp_kind = r["checkpoint"]
        frame["checkpoints_present"].add(cp_kind)
        if vhash and not frame["victim_tx_hash"]:
            frame["victim_tx_hash"] = vhash
        if r.get("ts_ms") is not None and (frame["ts_ms"] is None or r["ts_ms"] < frame["ts_ms"]):
            frame["ts_ms"] = r["ts_ms"]
        if r.get("slot_offset_ms") is not None and frame["slot_offset_ms"] is None:
            frame["slot_offset_ms"] = r["slot_offset_ms"]

        if cp_kind == "CP-1":
            if r.get("seen") is not False:
                frame["seen"] = True
        elif cp_kind == "CP-2":
            if (
                r.get("compiled_leg_ok") is True
                or (r.get("r2_probed_edges") or 0) > 0
                or (r.get("quoted_edges") or 0) > 0
                or r.get("all_pools_in_catalog") is True
            ):
                frame["quoted"] = True
        elif cp_kind == "CP-3":
            if r.get("cycle_enumerated") is True or (r.get("cycles_found") or 0) > 0:
                frame["enumerated"] = True
        elif cp_kind == "CP-4":
            frame["cp4_seen"] = True
            fail_reason = r.get("fail_or_revert_reason")
            bid = r.get("sim_coinbase_bid_wei")
            gross = r.get("sim_gross_wei")
            net = r.get("sim_net_wei")
            is_settled = fail_reason is None and (
                (bid is not None and bid > 0)
                or (gross is not None and gross > 0)
                or (net is not None and net > 0)
                or bool(r.get("canonical_pools"))
            )
            # Keep highest-bid settled CP-4 if multiple CP-4 records share the exact key
            prev_bid = frame["sim_coinbase_bid_wei"] or -1
            if is_settled and (not frame["cp4_settled"] or (bid or 0) >= prev_bid):
                frame["cp4_settled"] = True
                frame["fail_or_revert_reason"] = None
                if r.get("canonical_pools"):
                    frame["canonical_pools"] = list(r["canonical_pools"])
                    frame["pool_set"] = cpa.normalize_pool_set(r["canonical_pools"])
                frame["sim_gross_wei"] = gross
                frame["sim_base_gas_wei"] = r.get("sim_base_gas_wei")
                frame["sim_coinbase_bid_wei"] = bid
                frame["sim_net_wei"] = net
                frame["sim_gas_used"] = r.get("sim_gas_used")
                frame["winner_kind"] = r.get("winner_kind")
                frame["packed_cycles"] = r.get("packed_cycles")
                frame["is_packed"] = _is_packed_wave(frame["winner_kind"], frame["packed_cycles"])
                if r.get("packed_makers"):
                    frame["packed_makers"] = list(r["packed_makers"])
                if r.get("calldata_hex"):
                    frame["calldata_hex"] = r["calldata_hex"]
                if r.get("arb_tx_hash"):
                    frame["arb_tx_hash"] = r["arb_tx_hash"]
            elif not frame["cp4_settled"] and fail_reason:
                frame["fail_or_revert_reason"] = fail_reason
        elif cp_kind == "CP-5":
            if r.get("submitted") is not False:
                frame["cp5_submitted"] = True
            if r.get("target_builders"):
                existing = set(frame["target_builders"])
                for tb in r["target_builders"]:
                    if tb and tb not in existing:
                        frame["target_builders"].append(tb)
                        existing.add(tb)
            if r.get("overwritten_by"):
                frame["overwritten_by"] = r["overwritten_by"]
            if r.get("replacement_uuid") and not frame["replacement_uuid"]:
                frame["replacement_uuid"] = r["replacement_uuid"]
            if r.get("http_status") is not None:
                frame["http_status"] = r["http_status"]
            if r.get("builder_accepted") is not None:
                frame["builder_accepted"] = r["builder_accepted"]
            if r.get("builder_error"):
                frame["builder_error"] = r["builder_error"]
            if r.get("calldata_hex") and not frame["calldata_hex"]:
                frame["calldata_hex"] = r["calldata_hex"]
            if r.get("arb_tx_hash") and not frame["arb_tx_hash"]:
                frame["arb_tx_hash"] = r["arb_tx_hash"]
            if r.get("canonical_pools") and not frame["canonical_pools"]:
                frame["canonical_pools"] = list(r["canonical_pools"])
                frame["pool_set"] = cpa.normalize_pool_set(r["canonical_pools"])
            for fld in (
                "sim_gross_wei",
                "sim_base_gas_wei",
                "sim_coinbase_bid_wei",
                "sim_net_wei",
                "sim_gas_used",
                "winner_kind",
                "packed_cycles",
            ):
                if frame[fld] is None and r.get(fld) is not None:
                    frame[fld] = r[fld]
            frame["is_packed"] = _is_packed_wave(frame["winner_kind"], frame["packed_cycles"])

    # Enrich state-stream frames from optional `state-stream-shadow.jsonl` & finalize flags
    frames: List[Dict[str, Any]] = []
    waves_by_block: Dict[int, List[Dict[str, Any]]] = defaultdict(list)

    for frame in frames_by_key.values():
        if frame["source"] == "state-stream" and frame["seq"] is not None:
            sh = shadow_map.get(
                (frame["block_number"], frame["stream_name"], frame["seq"], frame["maker_slot"])
            )
            if sh:
                for fld in (
                    "arb_tx_hash",
                    "sim_gross_wei",
                    "sim_base_gas_wei",
                    "sim_coinbase_bid_wei",
                    "sim_net_wei",
                    "sim_gas_used",
                    "winner_kind",
                    "packed_cycles",
                    "replacement_uuid",
                ):
                    if frame[fld] is None and sh.get(fld) is not None:
                        frame[fld] = sh[fld]
                if not frame["target_builders"] and sh.get("target_builders"):
                    frame["target_builders"] = list(sh["target_builders"])
                frame["is_packed"] = _is_packed_wave(frame["winner_kind"], frame["packed_cycles"])

        if (
            frame["sim_net_wei"] is None
            and frame["sim_gross_wei"] is not None
            and frame["sim_base_gas_wei"] is not None
            and frame["sim_coinbase_bid_wei"] is not None
        ):
            frame["sim_net_wei"] = (
                frame["sim_gross_wei"] - frame["sim_base_gas_wei"] - frame["sim_coinbase_bid_wei"]
            )

        frame["has_wave"] = bool(frame["cp4_settled"] or frame["cp5_submitted"])
        frame["checkpoints_present"] = sorted(frame["checkpoints_present"])
        frames.append(frame)
        if frame["has_wave"] and frame["block_number"] > 0:
            waves_by_block[frame["block_number"]].append(frame)

    blocks_sorted = sorted(blocks_seen)
    run_mode = (
        max(cp_data["modes"].items(), key=lambda kv: kv[1])[0]
        if cp_data["modes"]
        else (log_meta["runMode"] or "unknown")
    )

    return {
        "runDir": abs_dir,
        "binaryGitSha": cp_data.get("binaryGitSha") or log_meta.get("binaryGitSha"),
        "mode": run_mode,
        "schemaVersions": cp_data.get("schemaVersions") or {},
        "invalidCheckpointLines": cp_data.get("invalidLines", 0),
        "checkpointCount": len(records),
        "frameCount": len(frames),
        "waveCount": sum(1 for f in frames if f["has_wave"]),
        "blocks": blocks_sorted,
        "hasShadowLog": bool(shadow_map),
        "hasLiveLog": log_meta["hasLiveLog"],
        "hasStdoutLog": log_meta["hasStdoutLog"],
        "perf": log_meta["perf"],
        "frames": frames,
        "wavesByBlock": waves_by_block,
    }


# ---------------------------------------------------------------------------
# Strict Two-Run Frame Alignment (Mode 1)
# ---------------------------------------------------------------------------
def _wave_bid(frame: Optional[Dict[str, Any]]) -> int:
    if not frame or not frame.get("has_wave"):
        return 0
    return int(frame.get("sim_coinbase_bid_wei") or 0)


def _wave_net(frame: Optional[Dict[str, Any]]) -> int:
    if not frame or not frame.get("has_wave"):
        return 0
    return int(frame.get("sim_net_wei") or 0)


def _wave_gross(frame: Optional[Dict[str, Any]]) -> int:
    if not frame or not frame.get("has_wave"):
        return 0
    return int(frame.get("sim_gross_wei") or 0)


def align_runs(old_run: Dict[str, Any], new_run: Dict[str, Any]) -> Dict[str, Any]:
    """
    Aligns frames between `--old` and `--new`:
      1. Primary key: `(block_number, source, stream_name, seq, maker_slot)`
      2. Victim fallback (for remaining unmatched frames carrying `victim_tx_hash`):
         `(block_number, source, victim_tx_hash, maker_slot)`

    Raises `ZeroMatchedFramesError` if `matched_frames == 0`.
    """
    cpa = get_checkpoint_audit_module()
    old_frames: List[Dict[str, Any]] = old_run["frames"]
    new_frames: List[Dict[str, Any]] = new_run["frames"]

    old_by_seq: Dict[Tuple[int, str, str, int, str], int] = {}
    new_by_seq: Dict[Tuple[int, str, str, int, str], int] = {}

    for i, f in enumerate(old_frames):
        if f["seq"] is not None:
            old_by_seq[(f["block_number"], f["source"], f["stream_name"], f["seq"], f["maker_slot"])] = i
    for j, f in enumerate(new_frames):
        if f["seq"] is not None:
            new_by_seq[(f["block_number"], f["source"], f["stream_name"], f["seq"], f["maker_slot"])] = j

    matched_pairs: List[Tuple[str, Dict[str, Any], Dict[str, Any]]] = []
    matched_old_idx: Set[int] = set()
    matched_new_idx: Set[int] = set()
    matched_by_seq = 0
    matched_by_victim = 0

    # Pass 1: exact (block_number, source, stream_name, seq, maker_slot)
    for k in sorted(set(old_by_seq.keys()) & set(new_by_seq.keys())):
        oi = old_by_seq[k]
        nj = new_by_seq[k]
        ov = old_frames[oi].get("victim_tx_hash")
        nv = new_frames[nj].get("victim_tx_hash")
        if ov and nv and ov != nv:
            # Local seq counter shifted across runs on distinct victim txs:
            # defer to Pass 2 so (block_number, source, victim_tx_hash, maker_slot) aligns accurately.
            continue
        matched_old_idx.add(oi)
        matched_new_idx.add(nj)
        matched_pairs.append(("seq_key", old_frames[oi], new_frames[nj]))
        matched_by_seq += 1

    # Pass 2: (block_number, source, victim_tx_hash, maker_slot) for unmatched victim frames
    old_by_victim: Dict[Tuple[int, str, str, str], int] = {}
    new_by_victim: Dict[Tuple[int, str, str, str], int] = {}
    for i, f in enumerate(old_frames):
        if i in matched_old_idx:
            continue
        if f.get("victim_tx_hash"):
            vk = (f["block_number"], f["source"], f["victim_tx_hash"], f["maker_slot"])
            old_by_victim.setdefault(vk, i)
    for j, f in enumerate(new_frames):
        if j in matched_new_idx:
            continue
        if f.get("victim_tx_hash"):
            vk = (f["block_number"], f["source"], f["victim_tx_hash"], f["maker_slot"])
            new_by_victim.setdefault(vk, j)

    for vk in sorted(set(old_by_victim.keys()) & set(new_by_victim.keys())):
        oi = old_by_victim[vk]
        nj = new_by_victim[vk]
        matched_old_idx.add(oi)
        matched_new_idx.add(nj)
        matched_pairs.append(("victim_key", old_frames[oi], new_frames[nj]))
        matched_by_victim += 1

    if not matched_pairs:
        raise ZeroMatchedFramesError(
            f"0 matched frames between --old ({old_run['runDir']}, frames={len(old_frames)}, "
            f"blocks={old_run['blocks'][:5]}..{old_run['blocks'][-1:]}) and "
            f"--new ({new_run['runDir']}, frames={len(new_frames)}, "
            f"blocks={new_run['blocks'][:5]}..{new_run['blocks'][-1:]}); "
            "alignment key=(block_number, source, stream_name, seq, maker_slot) / "
            "(block_number, source, victim_tx_hash, maker_slot)"
        )

    only_old_frames = [old_frames[i] for i in range(len(old_frames)) if i not in matched_old_idx]
    only_new_frames = [new_frames[j] for j in range(len(new_frames)) if j not in matched_new_idx]

    def _new_bucket() -> Dict[str, int]:
        return {
            "matched_frames": 0,
            "only_old_frames": 0,
            "only_new_frames": 0,
            "old_waves": 0,
            "new_waves": 0,
            "both_waves": 0,
            "only_old_waves": 0,
            "only_new_waves": 0,
            "old_bid_wei": 0,
            "new_bid_wei": 0,
            "bid_delta_wei": 0,
            "matched_bid_delta_wei": 0,
            "old_net_profit_wei": 0,
            "new_net_profit_wei": 0,
            "net_profit_delta_wei": 0,
            "matched_net_profit_delta_wei": 0,
            "old_gross_wei": 0,
            "new_gross_wei": 0,
            "gross_profit_delta_wei": 0,
        }

    totals = _new_bucket()
    per_source: Dict[str, Dict[str, int]] = {s: _new_bucket() for s in cpa.ALL_SOURCES}
    per_block: Dict[int, Dict[str, int]] = defaultdict(_new_bucket)
    wave_diffs: List[Dict[str, Any]] = []

    for match_kind, of, nf in matched_pairs:
        src = nf["source"]
        bn = nf["block_number"]
        sb = per_source.setdefault(src, _new_bucket())
        bb = per_block[bn]

        o_has = bool(of["has_wave"])
        n_has = bool(nf["has_wave"])
        o_bid, n_bid = _wave_bid(of), _wave_bid(nf)
        o_net, n_net = _wave_net(of), _wave_net(nf)
        o_gross, n_gross = _wave_gross(of), _wave_gross(nf)
        d_bid = n_bid - o_bid
        d_net = n_net - o_net
        d_gross = n_gross - o_gross

        for b in (totals, sb, bb):
            b["matched_frames"] += 1
            if o_has:
                b["old_waves"] += 1
            if n_has:
                b["new_waves"] += 1
            if o_has and n_has:
                b["both_waves"] += 1
            elif o_has and not n_has:
                b["only_old_waves"] += 1
            elif n_has and not o_has:
                b["only_new_waves"] += 1
            b["old_bid_wei"] += o_bid
            b["new_bid_wei"] += n_bid
            b["bid_delta_wei"] += d_bid
            b["matched_bid_delta_wei"] += d_bid
            b["old_net_profit_wei"] += o_net
            b["new_net_profit_wei"] += n_net
            b["net_profit_delta_wei"] += d_net
            b["matched_net_profit_delta_wei"] += d_net
            b["old_gross_wei"] += o_gross
            b["new_gross_wei"] += n_gross
            b["gross_profit_delta_wei"] += d_gross

        if o_has != n_has or d_bid != 0 or d_net != 0 or of["pool_set"] != nf["pool_set"]:
            wave_diffs.append(
                {
                    "matchKeyType": match_kind,
                    "blockNumber": bn,
                    "source": src,
                    "streamName": nf["stream_name"],
                    "seq": nf["seq"],
                    "makerSlot": nf["maker_slot"],
                    "victimTxHash": nf.get("victim_tx_hash") or of.get("victim_tx_hash"),
                    "oldHasWave": o_has,
                    "newHasWave": n_has,
                    "oldBidWei": str(o_bid),
                    "newBidWei": str(n_bid),
                    "bidDeltaWei": str(d_bid),
                    "oldNetWei": str(o_net),
                    "newNetWei": str(n_net),
                    "netDeltaWei": str(d_net),
                    "oldPools": sorted(of["pool_set"]),
                    "newPools": sorted(nf["pool_set"]),
                }
            )

    for of in only_old_frames:
        src = of["source"]
        bn = of["block_number"]
        sb = per_source.setdefault(src, _new_bucket())
        bb = per_block[bn]
        o_has = bool(of["has_wave"])
        o_bid, o_net, o_gross = _wave_bid(of), _wave_net(of), _wave_gross(of)
        for b in (totals, sb, bb):
            b["only_old_frames"] += 1
            if o_has:
                b["old_waves"] += 1
                b["only_old_waves"] += 1
            b["old_bid_wei"] += o_bid
            b["bid_delta_wei"] -= o_bid
            b["old_net_profit_wei"] += o_net
            b["net_profit_delta_wei"] -= o_net
            b["old_gross_wei"] += o_gross
            b["gross_profit_delta_wei"] -= o_gross

    for nf in only_new_frames:
        src = nf["source"]
        bn = nf["block_number"]
        sb = per_source.setdefault(src, _new_bucket())
        bb = per_block[bn]
        n_has = bool(nf["has_wave"])
        n_bid, n_net, n_gross = _wave_bid(nf), _wave_net(nf), _wave_gross(nf)
        for b in (totals, sb, bb):
            b["only_new_frames"] += 1
            if n_has:
                b["new_waves"] += 1
                b["only_new_waves"] += 1
            b["new_bid_wei"] += n_bid
            b["bid_delta_wei"] += n_bid
            b["new_net_profit_wei"] += n_net
            b["net_profit_delta_wei"] += n_net
            b["new_gross_wei"] += n_gross
            b["gross_profit_delta_wei"] += n_gross

    wave_diffs.sort(key=lambda d: abs(int(d["bidDeltaWei"])), reverse=True)

    def _stringify_wei(bucket: Dict[str, int]) -> Dict[str, Any]:
        out: Dict[str, Any] = {}
        for k, v in bucket.items():
            out[k] = str(v) if k.endswith("_wei") else v
        return out

    return {
        "matched_frames": totals["matched_frames"],
        "matched_by_seq_key": matched_by_seq,
        "matched_by_victim_key": matched_by_victim,
        "only_old_frames": totals["only_old_frames"],
        "only_new_frames": totals["only_new_frames"],
        "old_waves": totals["old_waves"],
        "new_waves": totals["new_waves"],
        "both_waves": totals["both_waves"],
        "only_old_waves": totals["only_old_waves"],
        "only_new_waves": totals["only_new_waves"],
        "old_bid_wei": str(totals["old_bid_wei"]),
        "new_bid_wei": str(totals["new_bid_wei"]),
        "bid_delta_wei": str(totals["bid_delta_wei"]),
        "matched_bid_delta_wei": str(totals["matched_bid_delta_wei"]),
        "old_net_profit_wei": str(totals["old_net_profit_wei"]),
        "new_net_profit_wei": str(totals["new_net_profit_wei"]),
        "net_profit_delta_wei": str(totals["net_profit_delta_wei"]),
        "matched_net_profit_delta_wei": str(totals["matched_net_profit_delta_wei"]),
        "old_gross_wei": str(totals["old_gross_wei"]),
        "new_gross_wei": str(totals["new_gross_wei"]),
        "gross_profit_delta_wei": str(totals["gross_profit_delta_wei"]),
        "per_source": {s: _stringify_wei(b) for s, b in per_source.items()},
        "per_block": {str(bn): _stringify_wei(b) for bn, b in sorted(per_block.items())},
        "top_wave_diffs": wave_diffs[:50],
    }


# ---------------------------------------------------------------------------
# Competitor Alignment Engine (Order-Independent Canonical Pool Set + Victim Tx)
# ---------------------------------------------------------------------------
def wave_matches_arb(wave: Dict[str, Any], arb: Dict[str, Any]) -> Optional[str]:
    """
    Tests whether a materialized wave matches an on-chain closed-cycle arb in the
    same block:
      1. Exact `arb_tx_hash == arb["txHash"]` -> `"tx_hash"`
      2. Victim alignment: if BOTH carry `victim_tx_hash`, they MUST match (equal ->
         `"victim_tx_hash+pool_set"` or `"victim_tx_hash"`; unequal -> `None`!)
      3. Order-independent canonical pool-set match via `pools_match_arb` (strictly
         preserving `<pool_address>:<pool_id>` for UniV4 / Balancer singletons!).
    """
    cpa = get_checkpoint_audit_module()
    arb_tx = (arb.get("txHash") or "").lower()
    if wave.get("arb_tx_hash") and arb_tx and wave["arb_tx_hash"] == arb_tx:
        return "tx_hash"

    arb_vhash = (arb.get("victimTxHash") or "").lower() or None
    wave_vhash = (wave.get("victim_tx_hash") or "").lower() or None
    arb_pools: FrozenSet[str] = cpa.normalize_pool_set(arb.get("canonicalPools") or [])
    wave_pools: FrozenSet[str] = wave.get("pool_set") or frozenset()
    pool_match = cpa.pools_match_arb(wave_pools, arb_pools, is_packed=bool(wave.get("is_packed")))

    if arb_vhash and wave_vhash:
        if arb_vhash == wave_vhash:
            return "victim_tx_hash+pool_set" if pool_match else "victim_tx_hash"
        return None

    return pool_match


def _pick_best_matching_wave(
    waves: Sequence[Dict[str, Any]],
    arb: Dict[str, Any],
) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
    best_wave: Optional[Dict[str, Any]] = None
    best_reason: Optional[str] = None
    best_rank: Tuple[int, int, int, int] = (-1, -1, -1, -1)

    for w in waves:
        reason = wave_matches_arb(w, arb)
        if reason is None:
            continue
        is_exact_tx = 1 if reason == "tx_hash" else 0
        is_exact_key = 1 if reason in ("victim_tx_hash+pool_set", "pool_set", "victim_tx_hash") else 0
        rank = (is_exact_tx, is_exact_key, _wave_bid(w), _wave_gross(w))
        if rank > best_rank:
            best_rank = rank
            best_wave = w
            best_reason = reason
    return (best_wave, best_reason)


def align_runs_with_competitors(
    blocks: Sequence[int],
    cp0: Dict[str, Any],
    primary_run: Dict[str, Any],
    old_run: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Aligns `primary_run` (i.e. `--new` in Mode 1, or `--run` in Mode 2) and optional
    `old_run` (`--old` in Mode 1) against CP-0 cached per-block competitors.

    Returns:
      - `per_block`: compact per-block rows ready for CSV/MD/JSON
      - `totals`: aggregate counts across all blocks
      - `claimed_win_cases`: ONLY those arbs where `primary_run` claims to beat the
        on-chain competitor's `builder_pay_wei` (used by selective `--with-cp6`!)
    """
    is_ab = old_run is not None
    cp0_blocks = cp0.get("blocks") or {}
    arbs_by_block: Dict[int, List[Dict[str, Any]]] = defaultdict(list)
    for arb in cp0.get("arbs") or []:
        arbs_by_block[int(arb["blockNumber"])].append(arb)

    primary_waves_by_block = primary_run["wavesByBlock"]
    old_waves_by_block = old_run["wavesByBlock"] if old_run is not None else {}

    per_block_rows: List[Dict[str, Any]] = []
    claimed_win_cases: List[Dict[str, Any]] = []
    old_claimed_win_cases: List[Dict[str, Any]] = []
    totals: Counter = Counter()
    by_kind: Dict[str, Counter] = {
        "U_propamm": Counter(),
        "U_victim": Counter(),
        "U_public_other": Counter(),
    }

    for bn in sorted({int(b) for b in blocks if int(b) > 0}):
        bmeta = cp0_blocks.get(str(bn)) or {}
        builder = str(bmeta.get("builder") or "unknown")
        arbs = arbs_by_block.get(bn, [])
        p_waves = primary_waves_by_block.get(bn, [])
        o_waves = old_waves_by_block.get(bn, []) if is_ab else []

        onchain_total = len(arbs)
        onchain_victim = sum(1 for a in arbs if a["arbKind"] == "U_victim")
        onchain_propamm = sum(1 for a in arbs if a["arbKind"] == "U_propamm")
        onchain_public = sum(1 for a in arbs if a["arbKind"] == "U_public_other")

        old_matched = 0
        new_matched = 0
        gained_vs_old = 0
        lost_vs_old = 0
        beats_comp = 0
        still_losing = 0
        caught_victim = 0
        caught_propamm = 0
        caught_public = 0
        bid_gaps: List[int] = []

        for arb in arbs:
            comp_pay = int(arb["builderPayWei"])
            p_wave, p_reason = _pick_best_matching_wave(p_waves, arb)
            o_wave, o_reason = _pick_best_matching_wave(o_waves, arb) if is_ab else (None, None)

            p_hit = p_wave is not None
            o_hit = o_wave is not None
            kind_bucket = by_kind.setdefault(arb["arbKind"], Counter())
            kind_bucket["onchain_total"] += 1

            if o_hit:
                old_matched += 1
                kind_bucket["old_matched"] += 1
                o_bid = _wave_bid(o_wave)
                o_landed_ours = bool(
                    o_wave.get("arb_tx_hash") and o_wave["arb_tx_hash"] == arb["txHash"]
                )
                if o_landed_ours or o_bid > comp_pay:
                    kind_bucket["old_beats_competitor"] += 1
                    old_claimed_win_cases.append(
                        {
                            "caseSource": "old_claimed_win",
                            "blockNumber": bn,
                            "txIndex": arb["txIndex"],
                            "winnerTxHash": arb["txHash"],
                            "winnerPayWei": comp_pay,
                            "winnerGasUsed": int(arb["gasUsed"]),
                            "arbKind": arb["arbKind"],
                            "blockBuilder": builder,
                            "makers": o_wave.get("packed_makers") or [],
                            "landedOurs": o_landed_ours,
                            "matchReason": o_reason,
                            "wave": {
                                "source": o_wave["source"],
                                "streamName": o_wave["stream_name"],
                                "seq": o_wave["seq"],
                                "makerSlot": o_wave["maker_slot"],
                                "simGrossWei": (
                                    str(o_wave["sim_gross_wei"])
                                    if o_wave.get("sim_gross_wei") is not None
                                    else None
                                ),
                                "simCoinbaseBidWei": str(o_bid),
                                "simGasUsed": o_wave.get("sim_gas_used"),
                                "winnerKind": o_wave.get("winner_kind"),
                                "packedCycles": o_wave.get("packed_cycles"),
                                "slotOffsetMs": o_wave.get("slot_offset_ms"),
                                "targetBuilders": o_wave.get("target_builders") or [],
                                "overwrittenBy": o_wave.get("overwritten_by"),
                                "replacementUuid": o_wave.get("replacement_uuid"),
                                "calldataHex": o_wave.get("calldata_hex"),
                                "arbTxHash": o_wave.get("arb_tx_hash"),
                            },
                        }
                    )
            if p_hit:
                new_matched += 1
                kind_bucket["new_matched"] += 1
                if arb["arbKind"] == "U_victim":
                    caught_victim += 1
                elif arb["arbKind"] == "U_propamm":
                    caught_propamm += 1
                else:
                    caught_public += 1

                p_bid = _wave_bid(p_wave)
                gap = p_bid - comp_pay
                bid_gaps.append(gap)
                landed_ours = bool(
                    p_wave.get("arb_tx_hash") and p_wave["arb_tx_hash"] == arb["txHash"]
                )
                if landed_ours or p_bid > comp_pay:
                    beats_comp += 1
                    kind_bucket["new_beats_competitor"] += 1
                    claimed_win_cases.append(
                        {
                            "caseSource": "claimed_win",
                            "blockNumber": bn,
                            "txIndex": arb["txIndex"],
                            "winnerTxHash": arb["txHash"],
                            "winnerPayWei": comp_pay,
                            "winnerGasUsed": int(arb["gasUsed"]),
                            "arbKind": arb["arbKind"],
                            "blockBuilder": builder,
                            "makers": p_wave.get("packed_makers") or [],
                            "landedOurs": landed_ours,
                            "matchReason": p_reason,
                            "wave": {
                                "source": p_wave["source"],
                                "streamName": p_wave["stream_name"],
                                "seq": p_wave["seq"],
                                "makerSlot": p_wave["maker_slot"],
                                "simGrossWei": (
                                    str(p_wave["sim_gross_wei"])
                                    if p_wave.get("sim_gross_wei") is not None
                                    else None
                                ),
                                "simCoinbaseBidWei": str(p_bid),
                                "simGasUsed": p_wave.get("sim_gas_used"),
                                "winnerKind": p_wave.get("winner_kind"),
                                "packedCycles": p_wave.get("packed_cycles"),
                                "slotOffsetMs": p_wave.get("slot_offset_ms"),
                                "targetBuilders": p_wave.get("target_builders") or [],
                                "overwrittenBy": p_wave.get("overwritten_by"),
                                "replacementUuid": p_wave.get("replacement_uuid"),
                                "calldataHex": p_wave.get("calldata_hex"),
                                "arbTxHash": p_wave.get("arb_tx_hash"),
                            },
                        }
                    )
                else:
                    still_losing += 1

            if is_ab:
                if p_hit and not o_hit:
                    gained_vs_old += 1
                    kind_bucket["gained_vs_old"] += 1
                elif o_hit and not p_hit:
                    lost_vs_old += 1
                    kind_bucket["lost_vs_old"] += 1

        best_bid_gap = max(bid_gaps) if bid_gaps else None
        missed = onchain_total - new_matched

        if is_ab:
            row: Dict[str, Any] = {
                "block_number": bn,
                "builder": builder,
                "onchain_arbs_total": onchain_total,
                "onchain_victim": onchain_victim,
                "onchain_propamm": onchain_propamm,
                "onchain_public": onchain_public,
                "old_matched_arbs": old_matched,
                "new_matched_arbs": new_matched,
                "gained_vs_old": gained_vs_old,
                "lost_vs_old": lost_vs_old,
                "new_beats_competitor": beats_comp,
                "still_losing_to_competitor": still_losing,
                "best_bid_gap_wei": str(best_bid_gap) if best_bid_gap is not None else "",
                "cp6_verdict": "",
            }
        else:
            row = {
                "block_number": bn,
                "builder": builder,
                "onchain_arbs_total": onchain_total,
                "onchain_victim": onchain_victim,
                "onchain_propamm": onchain_propamm,
                "onchain_public": onchain_public,
                "caught": new_matched,
                "missed": missed,
                "caught_victim": caught_victim,
                "caught_propamm": caught_propamm,
                "caught_public": caught_public,
                "beats_competitor": beats_comp,
                "still_losing_to_competitor": still_losing,
                "best_bid_gap_wei": str(best_bid_gap) if best_bid_gap is not None else "",
                "cp6_verdict": "",
            }
        per_block_rows.append(row)

        totals["blocks"] += 1
        totals["onchain_arbs_total"] += onchain_total
        totals["onchain_victim"] += onchain_victim
        totals["onchain_propamm"] += onchain_propamm
        totals["onchain_public"] += onchain_public
        totals["old_matched_arbs"] += old_matched
        totals["new_matched_arbs"] += new_matched
        totals["caught"] += new_matched
        totals["missed"] += missed
        totals["caught_victim"] += caught_victim
        totals["caught_propamm"] += caught_propamm
        totals["caught_public"] += caught_public
        totals["gained_vs_old"] += gained_vs_old
        totals["lost_vs_old"] += lost_vs_old
        totals["beats_competitor"] += beats_comp
        totals["new_beats_competitor"] += beats_comp
        totals["still_losing_to_competitor"] += still_losing

    return {
        "perBlock": per_block_rows,
        "totals": dict(totals),
        "byKind": {k: dict(v) for k, v in by_kind.items()},
        "claimedWinCases": claimed_win_cases,
        "oldClaimedWinCases": old_claimed_win_cases,
    }


def apply_cp6_verdicts_to_rows(
    per_block_rows: List[Dict[str, Any]],
    cp6_result: Dict[str, Any],
) -> None:
    verdicts_by_block: Dict[int, List[str]] = defaultdict(list)
    for case in cp6_result.get("cases") or []:
        bn = int(case["blockNumber"])
        v = str(case["verdict"])
        verdicts_by_block[bn].append(v)

    for row in per_block_rows:
        bn = int(row["block_number"])
        vlist = verdicts_by_block.get(bn)
        if vlist:
            row["cp6_verdict"] = ";".join(vlist)


# ---------------------------------------------------------------------------
# Compact Durable Output Writers (`per_block_summary.{csv,md}`, `compare_report.json`)
# ---------------------------------------------------------------------------
def write_per_block_csv(
    csv_path: str,
    per_block_rows: Sequence[Dict[str, Any]],
    mode: str,
) -> None:
    cols = AB_CSV_COLUMNS if mode == "ab_compare" else SINGLE_CSV_COLUMNS
    with open(csv_path, "w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=list(cols))
        writer.writeheader()
        for row in per_block_rows:
            writer.writerow({c: row.get(c, "") for c in cols})


def render_markdown_summary(report: Dict[str, Any]) -> str:
    cpa = get_checkpoint_audit_module()
    mode = report["mode"]
    lines: List[str] = []

    if mode == "ab_compare":
        lines.append("# Run Comparison & Competitor Alignment Report (A/B)")
    else:
        lines.append("# Single-Run Competitor Alignment Report")
    lines.append("")
    lines.append(f"- **Schema**: `{report['schema']}` | **Generated**: `{report['generatedAtUtc']}`")
    if mode == "ab_compare":
        old_m = report["runs"]["old"]
        new_m = report["runs"]["new"]
        lines.append(
            f"- **Old Run**: `{old_m['runDir']}` (`sha={old_m.get('binaryGitSha') or 'unknown'}`, "
            f"`mode={old_m['mode']}`, `frames={old_m['frameCount']}`, `waves={old_m['waveCount']}`)"
        )
        lines.append(
            f"- **New Run**: `{new_m['runDir']}` (`sha={new_m.get('binaryGitSha') or 'unknown'}`, "
            f"`mode={new_m['mode']}`, `frames={new_m['frameCount']}`, `waves={new_m['waveCount']}`)"
        )
    else:
        rm = report["runs"]["run"]
        lines.append(
            f"- **Run**: `{rm['runDir']}` (`sha={rm.get('binaryGitSha') or 'unknown'}`, "
            f"`mode={rm['mode']}`, `frames={rm['frameCount']}`, `waves={rm['waveCount']}`)"
        )

    bw = report["blockWindow"]
    lines.append(
        f"- **Block Window**: `{bw['start']}..={bw['end']}` (`{bw['count']}` blocks)"
    )
    comp = report["competitorAlignment"]
    lines.append(
        f"- **Competitor Cache**: `{comp.get('cacheDir') or 'none'}` "
        f"(`available={comp['available']}`, `blocksLoaded={comp['blocksLoaded']}`, "
        f"`hits={comp.get('cacheHits', 0)}`, `misses={comp.get('cacheMisses', 0)}`)"
    )
    lines.append("")

    if mode == "ab_compare" and report.get("frameDiff"):
        fd = report["frameDiff"]
        lines.append("## 1. Frame & Wave Alignment Summary (`--old` vs `--new`)")
        lines.append("")
        lines.append(
            f"- **Matched Frames**: `{fd['matched_frames']}` "
            f"(`seq_key={fd['matched_by_seq_key']}`, `victim_key={fd['matched_by_victim_key']}`) | "
            f"`only_old_frames={fd['only_old_frames']}`, `only_new_frames={fd['only_new_frames']}`"
        )
        lines.append(
            f"- **Waves**: `old={fd['old_waves']}`, `new={fd['new_waves']}`, `both={fd['both_waves']}`, "
            f"`only_old_waves={fd['only_old_waves']}`, `only_new_waves={fd['only_new_waves']}`"
        )
        lines.append(
            f"- **Bid Delta**: `{cpa.fmt_me(int(fd['bid_delta_wei']))}` "
            f"(`matched={cpa.fmt_me(int(fd['matched_bid_delta_wei']))}`) | "
            f"**Net Profit Delta**: `{cpa.fmt_me(int(fd['net_profit_delta_wei']))}` "
            f"(`matched={cpa.fmt_me(int(fd['matched_net_profit_delta_wei']))}`)"
        )
        lines.append("")
        lines.append(
            "| Source | Matched Frames | Old Waves | New Waves | Only Old | Only New | Bid Delta | Net Profit Delta |"
        )
        lines.append("|---|---:|---:|---:|---:|---:|---:|---:|")
        for src, sb in (fd.get("per_source") or {}).items():
            if (
                sb["matched_frames"] == 0
                and sb["old_waves"] == 0
                and sb["new_waves"] == 0
                and sb["only_old_frames"] == 0
                and sb["only_new_frames"] == 0
            ):
                continue
            lines.append(
                f"| `{src}` | {sb['matched_frames']} | {sb['old_waves']} | {sb['new_waves']} "
                f"| {sb['only_old_waves']} | {sb['only_new_waves']} "
                f"| {cpa.fmt_me(int(sb['bid_delta_wei']))} | {cpa.fmt_me(int(sb['net_profit_delta_wei']))} |"
            )
        lines.append("")

    sec_num = 2 if mode == "ab_compare" else 1
    lines.append(f"## {sec_num}. Per-Block Competitor Alignment Summary")
    lines.append("")
    tot = comp.get("totals") or {}
    if comp["available"]:
        if mode == "ab_compare":
            lines.append(
                f"- **Totals**: `onchain={tot.get('onchain_arbs_total', 0)}` "
                f"(`victim={tot.get('onchain_victim', 0)}`, `propamm={tot.get('onchain_propamm', 0)}`, "
                f"`public={tot.get('onchain_public', 0)}`) | "
                f"`old_matched={tot.get('old_matched_arbs', 0)}`, `new_matched={tot.get('new_matched_arbs', 0)}` | "
                f"`gained={tot.get('gained_vs_old', 0)}`, `lost={tot.get('lost_vs_old', 0)}` | "
                f"`new_beats={tot.get('new_beats_competitor', 0)}`, "
                f"`still_losing={tot.get('still_losing_to_competitor', 0)}`"
            )
        else:
            lines.append(
                f"- **Totals**: `onchain={tot.get('onchain_arbs_total', 0)}` "
                f"(`victim={tot.get('onchain_victim', 0)}`, `propamm={tot.get('onchain_propamm', 0)}`, "
                f"`public={tot.get('onchain_public', 0)}`) | "
                f"`caught={tot.get('caught', 0)}` (`victim={tot.get('caught_victim', 0)}`, "
                f"`propamm={tot.get('caught_propamm', 0)}`, `public={tot.get('caught_public', 0)}`), "
                f"`missed={tot.get('missed', 0)}` | "
                f"`beats={tot.get('beats_competitor', 0)}`, "
                f"`still_losing={tot.get('still_losing_to_competitor', 0)}`"
            )
    else:
        lines.append(f"- *Competitor alignment unavailable*: `{comp.get('reason')}`")
    lines.append("")

    cols = AB_CSV_COLUMNS if mode == "ab_compare" else SINGLE_CSV_COLUMNS
    lines.append("| " + " | ".join(cols) + " |")
    lines.append("|" + "|".join("---:" if c != "builder" and c != "cp6_verdict" else "---" for c in cols) + "|")
    for row in comp.get("perBlock") or []:
        vals = []
        for c in cols:
            v = row.get(c, "")
            if c == "best_bid_gap_wei" and v != "":
                vals.append(f"{v} ({cpa.fmt_me(int(v))})")
            else:
                vals.append(str(v) if v != "" else "-")
        lines.append("| " + " | ".join(vals) + " |")
    lines.append("")

    cp6 = report["cp6ClaimedWins"]
    lines.append(f"## {sec_num + 1}. Selective `CP-6` BotVM Witness (Claimed Wins Only)")
    lines.append("")
    if cp6.get("enabled"):
        lines.append(
            f"- **Claimed Wins**: `{cp6.get('claimedWinCount', 0)}` | "
            f"**Evaluated**: `{cp6.get('casesEvaluated', 0)}` | "
            f"**Verdicts**: `{cp6.get('verdictCounts') or {}}`"
        )
        if cp6.get("cases"):
            lines.append("")
            lines.append("| Block | Source (`slot`) | Builder | Comp Pay | Our Bid/Paid | Verdict | Reason |")
            lines.append("|---:|---|---|---:|---:|---|---|")
            for c in cp6["cases"]:
                lines.append(
                    f"| `{c['blockNumber']}` (tx `{c['txIndex']}`) | `{c['source']}` (`{c['makerSlot']}`) "
                    f"| `{c['blockBuilder']}` | {cpa.fmt_me(int(c['winnerPayWei']))} "
                    f"| {cpa.fmt_me(int(c['actualOrSimPaidWei']))} | **`{c['verdict']}`** | {c['reason']} |"
                )
    else:
        lines.append(
            f"- *Skipped (`--with-cp6` not set; claimed wins in window: `{cp6.get('claimedWinCount', 0)}`).*"
        )
    lines.append("")

    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------------------
# High-Level Orchestrator (Importable for Tests & Programmatic Use)
# ---------------------------------------------------------------------------
def compare_runs(
    *,
    old_dir: Optional[str] = None,
    new_dir: Optional[str] = None,
    single_run_dir: Optional[str] = None,
    competitor_cache: Optional[str] = None,
    reth_rpc: Optional[str] = reth_exporter.DEFAULT_RETH_RPC,
    reth_client: Optional[Any] = None,
    enable_competitors: bool = True,
    blocks_spec: Optional[str] = None,
    with_cp6: bool = False,
    botvm_address: Optional[str] = None,
    botvm_owner: Optional[str] = None,
    max_cp6_cases: Optional[int] = 50,
    venues_root: Optional[str] = None,
    release_dir: Optional[str] = None,
    out_dir: Optional[str] = None,
) -> Dict[str, Any]:
    cpa = get_checkpoint_audit_module()
    t0 = time.time()

    if single_run_dir is not None:
        if old_dir is not None or new_dir is not None:
            raise ValueError("Cannot combine --run with --old/--new")
        mode = "single_run"
    else:
        if not old_dir or not new_dir:
            raise ValueError("Must specify either (--old AND --new) or --run")
        mode = "ab_compare"

    block_filter: Optional[Set[int]] = None
    explicit_blocks: Optional[List[int]] = None
    if blocks_spec:
        explicit_blocks = cpa.parse_blocks_arg(blocks_spec)
        block_filter = set(explicit_blocks)

    if mode == "ab_compare":
        old_run = load_run_artifacts(old_dir, block_filter=block_filter)  # type: ignore[arg-type]
        new_run = load_run_artifacts(new_dir, block_filter=block_filter)  # type: ignore[arg-type]
        frame_diff = align_runs(old_run, new_run)
        target_blocks = (
            explicit_blocks
            if explicit_blocks is not None
            else sorted(set(old_run["blocks"]) | set(new_run["blocks"]))
        )
        default_out = os.path.join(new_run["runDir"], "compare-report")
    else:
        old_run = None
        new_run = load_run_artifacts(single_run_dir, block_filter=block_filter)  # type: ignore[arg-type]
        frame_diff = None
        target_blocks = explicit_blocks if explicit_blocks is not None else list(new_run["blocks"])
        default_out = os.path.join(new_run["runDir"], "compare-report")

    out_dir_abs = os.path.abspath(out_dir) if out_dir else default_out
    os.makedirs(out_dir_abs, exist_ok=True)
    cache_dir_abs = (
        os.path.abspath(competitor_cache)
        if competitor_cache
        else os.path.join(out_dir_abs, "competitor-cache")
    )

    if reth_client is not None:
        reth = reth_client
        reth_meta = {
            "url": getattr(reth, "rpc_url", "custom"),
            "reachable": bool(getattr(reth, "reachable", True)),
            "headBlock": getattr(reth, "head_block", None),
            "probeError": getattr(reth, "probe_error", None),
            "rpcCalls": int(getattr(reth, "rpc_calls", 0)),
            "concurrency": 1,
        }
    else:
        reth = None
        reth_meta = {
            "url": (reth_rpc or "none") if (enable_competitors or with_cp6) else "none",
            "reachable": False,
            "headBlock": None,
            "probeError": None,
            "rpcCalls": 0,
            "concurrency": 1,
        }

    if enable_competitors:
        cp0 = cpa.load_cp0_from_competitor_cache(
            target_blocks=target_blocks,
            cache_dir=cache_dir_abs,
            reth=reth,
            reth_rpc_url=None if reth is not None else reth_rpc,
            venues_root=venues_root,
            release_dir=release_dir,
        )
        lazy_client = cp0.pop("_rethClient", None)
        if reth is None and lazy_client is not None:
            reth = lazy_client
            reth_meta = {
                "url": reth.rpc_url,
                "reachable": bool(reth.reachable),
                "headBlock": reth.head_block,
                "probeError": reth.probe_error,
                "rpcCalls": int(reth.rpc_calls),
                "concurrency": 1,
            }
    else:
        cp0 = cpa._empty_cp0_result("disabled_by_flag", 0.0, cache_dir=None)

    comp_aligned = align_runs_with_competitors(
        blocks=target_blocks,
        cp0=cp0,
        primary_run=new_run,
        old_run=old_run,
    )
    claimed_win_cases = comp_aligned["claimedWinCases"]
    old_claimed_win_cases = comp_aligned["oldClaimedWinCases"]

    bvm_addr = botvm_address or cpa.DEFAULT_BOTVM_ADDRESS
    bvm_owner = botvm_owner or cpa.DEFAULT_BOTVM_OWNER
    if with_cp6:
        if reth is None and (claimed_win_cases or (mode == "ab_compare" and old_claimed_win_cases)):
            reth, reth_meta = cpa.create_reth_client(reth_rpc)
        cp6_res = cpa.evaluate_cp6_for_claimed_wins(
            reth=reth,
            claimed_win_cases=claimed_win_cases,
            blocks_meta=cp0.get("blocks") or {},
            botvm_address=bvm_addr,
            botvm_owner=bvm_owner,
            max_cases=max_cp6_cases,
        )
        cp6_res["claimedWinCount"] = len(claimed_win_cases)
        apply_cp6_verdicts_to_rows(comp_aligned["perBlock"], cp6_res)
        if mode == "ab_compare":
            old_cp6_res = cpa.evaluate_cp6_for_claimed_wins(
                reth=reth,
                claimed_win_cases=old_claimed_win_cases,
                blocks_meta=cp0.get("blocks") or {},
                botvm_address=bvm_addr,
                botvm_owner=bvm_owner,
                max_cases=max_cp6_cases,
            )
            old_cp6_res["claimedWinCount"] = len(old_claimed_win_cases)
        else:
            old_cp6_res = None
    else:
        cp6_res = {
            "enabled": False,
            "available": False,
            "botvmAddress": bvm_addr,
            "claimedWinCount": len(claimed_win_cases),
            "casesEvaluated": 0,
            "verdictCounts": {},
            "cases": [],
        }
        old_cp6_res = None

    if reth is not None:
        reth_meta["rpcCalls"] = int(getattr(reth, "rpc_calls", 0))

    def _run_meta(r: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "runDir": r["runDir"],
            "binaryGitSha": r.get("binaryGitSha"),
            "mode": r["mode"],
            "schemaVersions": r["schemaVersions"],
            "invalidCheckpointLines": r["invalidCheckpointLines"],
            "checkpointCount": r["checkpointCount"],
            "frameCount": r["frameCount"],
            "waveCount": r["waveCount"],
            "blockCount": len(r["blocks"]),
            "hasShadowLog": r["hasShadowLog"],
            "hasLiveLog": r["hasLiveLog"],
            "hasStdoutLog": r["hasStdoutLog"],
            "perf": r.get("perf") or {},
        }

    runs_meta = (
        {"old": _run_meta(old_run), "new": _run_meta(new_run)}
        if mode == "ab_compare" and old_run is not None
        else {"run": _run_meta(new_run)}
    )

    report: Dict[str, Any] = {
        "schema": SCHEMA_VERSION,
        "mode": mode,
        "generatedAtUtc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "outDir": out_dir_abs,
        "runs": runs_meta,
        "blockWindow": {
            "count": len(target_blocks),
            "start": min(target_blocks) if target_blocks else None,
            "end": max(target_blocks) if target_blocks else None,
        },
        "rethRpc": reth_meta,
        "frameDiff": frame_diff,
        "competitorAlignment": {
            "available": bool(cp0.get("available")),
            "reason": cp0.get("reason"),
            "cacheDir": cache_dir_abs if enable_competitors else None,
            "cacheHits": cp0.get("cacheHits", 0),
            "cacheMisses": cp0.get("cacheMisses", 0),
            "blocksLoaded": cp0.get("blocksScanned", 0),
            "ethUsdRefPrice": cp0.get("ethUsdRefPrice"),
            "wbtcEthRefPrice": cp0.get("wbtcEthRefPrice"),
            "totals": comp_aligned["totals"],
            "byKind": comp_aligned["byKind"],
            "perBlock": comp_aligned["perBlock"],
        },
        "cp6ClaimedWins": cp6_res,
        "oldCp6ClaimedWins": old_cp6_res,
        "elapsedSec": round(time.time() - t0, 3),
    }

    csv_out = os.path.join(out_dir_abs, "per_block_summary.csv")
    md_out = os.path.join(out_dir_abs, "per_block_summary.md")
    json_out = os.path.join(out_dir_abs, "compare_report.json")

    write_per_block_csv(csv_out, comp_aligned["perBlock"], mode=mode)
    with open(md_out, "w", encoding="utf-8") as fh:
        fh.write(render_markdown_summary(report))
    with open(json_out, "w", encoding="utf-8") as fh:
        json.dump(report, fh, indent=2, sort_keys=False)
        fh.write("\n")

    report["artifacts"] = {
        "csv": csv_out,
        "markdown": md_out,
        "json": json_out,
    }
    return report


# ---------------------------------------------------------------------------
# CLI Entry Point
# ---------------------------------------------------------------------------
def build_arg_parser() -> argparse.ArgumentParser:
    cpa = get_checkpoint_audit_module()
    parser = argparse.ArgumentParser(
        description="Unified Run A/B Comparison & Per-Block Competitor Alignment Tool"
    )
    parser.add_argument("--old", default=None, help="Baseline run directory (Mode 1: A/B compare)")
    parser.add_argument("--new", default=None, help="Candidate run directory (Mode 1: A/B compare)")
    parser.add_argument("--run", default=None, help="Single run directory (Mode 2: single-run vs competitors)")
    parser.add_argument(
        "--competitor-cache",
        default=None,
        help="Shared per-block competitor cache directory (default: <out_dir>/competitor-cache)",
    )
    parser.add_argument(
        "--reth-rpc",
        default=reth_exporter.DEFAULT_RETH_RPC,
        help=f"Local loopback Reth HTTP JSON-RPC URL or 'none' (default: {reth_exporter.DEFAULT_RETH_RPC})",
    )
    parser.add_argument(
        "--no-competitors",
        action="store_true",
        help="Skip competitor alignment (pure frame diff in Mode 1)",
    )
    parser.add_argument(
        "--blocks",
        default=None,
        help="Optional inclusive block range '<start>..<end>'",
    )
    parser.add_argument(
        "--with-cp6",
        action="store_true",
        help="Run selective CP-6 BotVM v5 witness ONLY on blocks where --new/--run claims to beat competitor",
    )
    parser.add_argument(
        "--botvm-address",
        default=cpa.DEFAULT_BOTVM_ADDRESS,
        help=f"Deployed BotVM v5 contract address (default: {cpa.DEFAULT_BOTVM_ADDRESS})",
    )
    parser.add_argument(
        "--botvm-owner",
        default=cpa.DEFAULT_BOTVM_OWNER,
        help=f"Deployed BotVM v5 owner address (default: {cpa.DEFAULT_BOTVM_OWNER})",
    )
    parser.add_argument(
        "--max-cp6-cases",
        type=int,
        default=50,
        help="Maximum selective CP-6 claimed-win cases to evaluate (default: 50)",
    )
    parser.add_argument("--venues-root", default=None, help="Optional venues/selector-native root")
    parser.add_argument("--release-dir", default=None, help="Optional release dir for Rust coverage policy")
    parser.add_argument(
        "--out-dir",
        default=None,
        help="Output directory for per_block_summary.{csv,md} and compare_report.json",
    )
    parser.add_argument(
        "--assert-rsi-gate",
        action="store_true",
        help="Opt-in RSI Gate-B assertion (exits 3 on failure; inert when omitted)",
    )
    parser.add_argument(
        "--gate-receipt-out",
        default=None,
        help="Optional output path for SHA-bound rsi-gate-bc/v1 JSON receipt",
    )
    parser.add_argument(
        "--external-cp6-witness",
        default=None,
        help="Optional external verified Gate-C deployed_botvm_calldata_trace witness JSON",
    )
    return parser


def _verified_win_keys(
    cp6_block: Optional[Dict[str, Any]],
    arb_kind: Optional[str] = None,
) -> Set[Tuple[int, int]]:
    out: Set[Tuple[int, int]] = set()
    if not isinstance(cp6_block, dict):
        return out
    for c in cp6_block.get("cases") or []:
        if arb_kind is not None and c.get("arbKind") != arb_kind:
            continue
        verdict = c.get("verdict")
        if verdict == "LANDED_ONCHAIN":
            out.add((int(c["blockNumber"]), int(c["txIndex"])))
        elif verdict == "WOULD_LAND":
            tr = c.get("traceResult") or {}
            if (
                c.get("replayFidelity") == "deployed_botvm_calldata_trace"
                and tr.get("accountingParityOk") is True
            ):
                out.add((int(c["blockNumber"]), int(c["txIndex"])))
    return out


def _external_witness_verified(path: Optional[str]) -> bool:
    if not path or not os.path.isfile(path):
        return False
    try:
        doc = json.load(open(path, "r", encoding="utf-8"))
    except Exception:
        return False
    return bool(
        isinstance(doc, dict)
        and doc.get("passed") is True
        and doc.get("replayFidelity") == "deployed_botvm_calldata_trace"
        and doc.get("accountingParityOk") is True
        and doc.get("verdict") == "WOULD_LAND"
    )


def evaluate_rsi_gate(
    report: Dict[str, Any],
    external_witness_path: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Opt-in RSI Gate-B verifier:
      - Zero regression ONLY on verified true wins (`LANDED_ONCHAIN` or
        `deployed_botvm_calldata_trace` + `accountingParityOk == True` `WOULD_LAND`)
        separately for `U_propamm` and `U_victim` (dropping old reverting/ghost/outbid
        waves is allowed and NEVER penalized!).
      - Requires `net_verified_win_gain >= 1` OR a valid external Gate-C witness JSON.
      - Enforces jitter-tolerant `wall-1x` latency/preemption bounds when both runs
        have `>= 10` evaluated frames.
    """
    reasons: List[str] = []
    if report.get("mode") != "ab_compare":
        reasons.append("rsi gate requires ab_compare mode (--old and --new)")

    new_cp6 = report.get("cp6ClaimedWins") or {}
    old_cp6 = report.get("oldCp6ClaimedWins") or {}
    if not new_cp6.get("enabled"):
        reasons.append("rsi gate requires --with-cp6 (real BotVM v5 calldata verification)")

    old_prop = _verified_win_keys(old_cp6, "U_propamm")
    new_prop = _verified_win_keys(new_cp6, "U_propamm")
    old_vic = _verified_win_keys(old_cp6, "U_victim")
    new_vic = _verified_win_keys(new_cp6, "U_victim")
    old_all = _verified_win_keys(old_cp6, None)
    new_all = _verified_win_keys(new_cp6, None)

    prop_lost = sorted(old_prop - new_prop)
    vic_lost = sorted(old_vic - new_vic)
    if prop_lost:
        reasons.append(f"U_propamm verified true wins regressed: {prop_lost}")
    if vic_lost:
        reasons.append(f"U_victim verified true wins regressed: {vic_lost}")

    ext_ok = _external_witness_verified(external_witness_path)
    net_gain = len(new_all) - len(old_all)
    if net_gain < 1 and not ext_ok:
        reasons.append(
            f"no net verified WOULD_LAND gain (old={len(old_all)}, new={len(new_all)}, delta={net_gain}) "
            "and no valid --external-cp6-witness provided"
        )

    runs = report.get("runs") or {}
    old_meta = runs.get("old") or {}
    new_meta = runs.get("new") or {}
    old_perf = old_meta.get("perf") or {}
    new_perf = new_meta.get("perf") or {}
    latency_check: Dict[str, Any] = {"checked": False}
    if (
        int(old_perf.get("evaluatedFrames") or 0) >= 10
        and int(new_perf.get("evaluatedFrames") or 0) >= 10
        and old_perf.get("e2eP50Ms") is not None
        and new_perf.get("e2eP50Ms") is not None
    ):
        old_p50 = float(old_perf["e2eP50Ms"])
        new_p50 = float(new_perf["e2eP50Ms"])
        p50_limit = max(75.0, old_p50 * 1.30 + 15.0)
        latency_check = {
            "checked": True,
            "oldP50Ms": old_p50,
            "newP50Ms": new_p50,
            "p50LimitMs": round(p50_limit, 3),
        }
        if new_p50 > p50_limit:
            reasons.append(
                f"e2e P50 latency regressed beyond tolerance: new={new_p50}ms > limit={p50_limit:.1f}ms (old={old_p50}ms)"
            )
        if old_perf.get("preemptedRatePct") is not None and new_perf.get("preemptedRatePct") is not None:
            old_pr = float(old_perf["preemptedRatePct"])
            new_pr = float(new_perf["preemptedRatePct"])
            pr_limit = max(35.0, old_pr + 15.0)
            latency_check["oldPreemptedRatePct"] = old_pr
            latency_check["newPreemptedRatePct"] = new_pr
            latency_check["preemptedLimitPct"] = round(pr_limit, 2)
            if new_pr > pr_limit:
                reasons.append(
                    f"preempted rate regressed beyond tolerance: new={new_pr}% > limit={pr_limit:.1f}% (old={old_pr}%)"
                )

    new_sha = str(new_meta.get("binaryGitSha") or "")
    old_sha = str(old_meta.get("binaryGitSha") or "")
    return {
        "schema": "rsi-gate-bc/v1",
        "generatedAtUtc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "oldShortSha": old_sha[:12] if old_sha else None,
        "newShortSha": new_sha[:12] if new_sha else None,
        "newFullSha": new_sha if len(new_sha) == 40 else None,
        "passed": len(reasons) == 0,
        "reasons": reasons,
        "externalWitnessAccepted": ext_ok,
        "verifiedWins": {
            "oldAll": len(old_all),
            "newAll": len(new_all),
            "netDelta": net_gain,
            "U_propamm": {"old": len(old_prop), "new": len(new_prop), "lost": prop_lost},
            "U_victim": {"old": len(old_vic), "new": len(new_vic), "lost": vic_lost},
        },
        "latencyCheck": latency_check,
    }


def main(argv: Optional[List[str]] = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    has_run = args.run is not None
    has_old = args.old is not None
    has_new = args.new is not None
    if has_run and (has_old or has_new):
        print("ERROR: --run cannot be combined with --old/--new", file=sys.stderr)
        return 2
    if not has_run and not (has_old and has_new):
        print("ERROR: specify either (--old <dir> --new <dir>) or (--run <dir>)", file=sys.stderr)
        return 2

    try:
        report = compare_runs(
            old_dir=args.old,
            new_dir=args.new,
            single_run_dir=args.run,
            competitor_cache=args.competitor_cache,
            reth_rpc=args.reth_rpc,
            enable_competitors=not args.no_competitors,
            blocks_spec=args.blocks,
            with_cp6=args.with_cp6,
            botvm_address=args.botvm_address,
            botvm_owner=args.botvm_owner,
            max_cp6_cases=args.max_cp6_cases,
            venues_root=args.venues_root,
            release_dir=args.release_dir,
            out_dir=args.out_dir,
        )
    except ZeroMatchedFramesError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2
    except (FileNotFoundError, ValueError, RuntimeError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    comp = report["competitorAlignment"]
    tot = comp["totals"]
    cp6 = report["cp6ClaimedWins"]
    if report["mode"] == "ab_compare":
        fd = report["frameDiff"]
        print(
            f"[compare-runs] mode=ab_compare blocks={report['blockWindow']['count']} "
            f"| matched_frames={fd['matched_frames']} (only_old_waves={fd['only_old_waves']}, "
            f"only_new_waves={fd['only_new_waves']}, bid_delta_wei={fd['bid_delta_wei']}) "
            f"| onchain_arbs={tot.get('onchain_arbs_total', 0)} "
            f"(old_matched={tot.get('old_matched_arbs', 0)}, new_matched={tot.get('new_matched_arbs', 0)}, "
            f"gained={tot.get('gained_vs_old', 0)}, lost={tot.get('lost_vs_old', 0)}, "
            f"beats={tot.get('new_beats_competitor', 0)}, losing={tot.get('still_losing_to_competitor', 0)}) "
            f"| cp6_eval={cp6.get('casesEvaluated', 0)}/{cp6.get('claimedWinCount', 0)}"
        )
    else:
        print(
            f"[compare-runs] mode=single_run blocks={report['blockWindow']['count']} "
            f"| onchain_arbs={tot.get('onchain_arbs_total', 0)} "
            f"(caught={tot.get('caught', 0)}, missed={tot.get('missed', 0)}, "
            f"beats={tot.get('beats_competitor', 0)}, losing={tot.get('still_losing_to_competitor', 0)}) "
            f"| cp6_eval={cp6.get('casesEvaluated', 0)}/{cp6.get('claimedWinCount', 0)}"
        )
    art = report["artifacts"]
    print(f"[compare-runs] wrote: {art['csv']}")
    print(f"[compare-runs] wrote: {art['markdown']}")
    print(f"[compare-runs] wrote: {art['json']}")

    if args.assert_rsi_gate or args.gate_receipt_out:
        gate = evaluate_rsi_gate(report, external_witness_path=args.external_cp6_witness)
        report["rsiGate"] = gate
        if args.gate_receipt_out:
            receipt_dir = os.path.dirname(os.path.abspath(args.gate_receipt_out))
            if receipt_dir:
                os.makedirs(receipt_dir, exist_ok=True)
            tmp_path = f"{args.gate_receipt_out}.tmp.{os.getpid()}"
            with open(tmp_path, "w", encoding="utf-8") as fh:
                json.dump(gate, fh, indent=2)
                fh.write("\n")
            os.replace(tmp_path, args.gate_receipt_out)
            print(f"[compare-runs] wrote gate receipt: {args.gate_receipt_out}")
        if args.assert_rsi_gate:
            if gate["passed"]:
                print(
                    f"[compare-runs] RSI_GATE PASS: old_wins={gate['verifiedWins']['oldAll']} "
                    f"new_wins={gate['verifiedWins']['newAll']} delta={gate['verifiedWins']['netDelta']}"
                )
            else:
                print("[compare-runs] RSI_GATE FAIL:", file=sys.stderr)
                for r in gate["reasons"]:
                    print(f"  - {r}", file=sys.stderr)
                return 3
    return 0


if __name__ == "__main__":
    sys.exit(main())
