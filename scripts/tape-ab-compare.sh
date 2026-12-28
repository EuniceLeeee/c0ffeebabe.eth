#!/usr/bin/env bash
# C12.1 Offline A/B Tape Comparison Harness (`scripts/tape-ab-compare.sh`)
#
# Usage:
#   scripts/tape-ab-compare.sh <baseline_bin> <candidate_bin> [tape_dir] \
#       [--mode deterministic-parity|live-equivalent] [--from-block <N>] [--to-block <N>] [--allow-strategy-diff]
#
# Hard invariants:
# - Strictly 100% offline (unsets all RPC/WS/MDBX/Alchemy env vars and NEVER passes --rpc-url).
# - Runs BOTH binaries against the exact same persistent tape directory into isolated temp run dirs.
# - Compares per-frame `(stream, target_block, seq)` profitability, selected route,
#   `best_gross_wei`, and `net_wei` with a strict 0-wei diff assertion unless
#   `--allow-strategy-diff` is supplied (in which case ONLY differing frames are listed).
# - Prints Latency P50/P90/Max and Wall/CPU deltas between baseline and candidate.

set -euo pipefail

usage() {
  cat <<'EOF' >&2
Usage: scripts/tape-ab-compare.sh <baseline_bin> <candidate_bin> [tape_dir] [--mode deterministic-parity|live-equivalent] [--from-block <N>] [--to-block <N>] [--allow-strategy-diff]

Environment:
  MEV_TEST_TAPE_DIR   Default tape directory (fallback: /opt/mev-cloud/golden-stage0/tapes/latest)
  MEV_AB_KEEP_TMP     Set to 1 to preserve temporary run directories after exit
EOF
}

if [[ $# -lt 2 ]]; then
  usage
  exit 2
fi

BASELINE_BIN="$1"
CANDIDATE_BIN="$2"
shift 2

TAPE_DIR="${MEV_TEST_TAPE_DIR:-/opt/mev-cloud/golden-stage0/tapes/latest}"
MODE="deterministic-parity"
ALLOW_STRATEGY_DIFF=0
TAPE_DIR_SET=0
FROM_BLOCK=""
TO_BLOCK=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode)
      if [[ $# -lt 2 ]]; then
        echo "error: --mode requires an argument (deterministic-parity|live-equivalent)" >&2
        exit 2
      fi
      MODE="$2"
      shift 2
      ;;
    --mode=*)
      MODE="${1#*=}"
      shift
      ;;
    --from-block)
      if [[ $# -lt 2 ]]; then
        echo "error: --from-block requires a block number" >&2
        exit 2
      fi
      FROM_BLOCK="$2"
      shift 2
      ;;
    --from-block=*)
      FROM_BLOCK="${1#*=}"
      shift
      ;;
    --to-block)
      if [[ $# -lt 2 ]]; then
        echo "error: --to-block requires a block number" >&2
        exit 2
      fi
      TO_BLOCK="$2"
      shift 2
      ;;
    --to-block=*)
      TO_BLOCK="${1#*=}"
      shift
      ;;
    --allow-strategy-diff)
      ALLOW_STRATEGY_DIFF=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "error: unknown flag '$1'" >&2
      usage
      exit 2
      ;;
    *)
      if [[ $TAPE_DIR_SET -eq 0 ]]; then
        TAPE_DIR="$1"
        TAPE_DIR_SET=1
        shift
      else
        echo "error: unexpected positional argument '$1'" >&2
        usage
        exit 2
      fi
      ;;
  esac
done

case "$MODE" in
  deterministic-parity|live-equivalent) ;;
  *)
    echo "error: invalid --mode '$MODE' (expected deterministic-parity or live-equivalent)" >&2
    exit 2
    ;;
esac

if [[ ! -x "$BASELINE_BIN" ]]; then
  echo "error: baseline binary is not executable: $BASELINE_BIN" >&2
  exit 2
fi
if [[ ! -x "$CANDIDATE_BIN" ]]; then
  echo "error: candidate binary is not executable: $CANDIDATE_BIN" >&2
  exit 2
fi
if [[ ! -e "$TAPE_DIR" ]]; then
  echo "error: tape directory does not exist: $TAPE_DIR" >&2
  exit 2
fi

# Strictly enforce offline 0-CU execution: clear ALL live RPC/WS/MDBX/Alchemy env variables!
unset MAINNET_RPC_URL RPC_URL RETH_WS_URL SEARCHER_RETH_MDBX_PATH \
      SEARCHER_LIVE_RPC_URL SEARCHER_LIVE_WS_URL MAINNET_WS_URL \
      SEARCHER_BEACON_SSE_URL ALCHEMY_API_KEY SEARCHER_RPC_URL

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/mev-tape-ab.XXXXXX")"
BASE_RUN_DIR="${TMP_ROOT}/baseline"
CAND_RUN_DIR="${TMP_ROOT}/candidate"
BASE_METRICS="${TMP_ROOT}/baseline-proc.json"
CAND_METRICS="${TMP_ROOT}/candidate-proc.json"
mkdir -p "$BASE_RUN_DIR" "$CAND_RUN_DIR"

cleanup() {
  if [[ "${MEV_AB_KEEP_TMP:-0}" != "1" ]]; then
    rm -rf "$TMP_ROOT"
  else
    echo "[tape-ab] preserved temp run dirs under: $TMP_ROOT" >&2
  fi
}
trap cleanup EXIT

REPLAY_TIMING="sequential"
if [[ "$MODE" == "live-equivalent" ]]; then
  REPLAY_TIMING="wall-1x"
fi

EXTRA_RELEASE_FLAGS=()
if [[ -n "${MEV_EXPECTED_RELEASE_SHA256:-}" ]]; then
  EXTRA_RELEASE_FLAGS+=(--expected-release-sha256 "$MEV_EXPECTED_RELEASE_SHA256")
else
  EXTRA_RELEASE_FLAGS+=(--allow-unpinned-release)
fi
if [[ -n "$FROM_BLOCK" ]]; then
  EXTRA_RELEASE_FLAGS+=(--from-block "$FROM_BLOCK")
fi
if [[ -n "$TO_BLOCK" ]]; then
  EXTRA_RELEASE_FLAGS+=(--to-block "$TO_BLOCK")
fi

run_offline_bin() {
  local label="$1"
  local bin_path="$2"
  local run_dir="$3"
  local metrics_json="$4"
  echo "[tape-ab] running ${label}: ${bin_path} (mode=${MODE}, timing=${REPLAY_TIMING}, tape=${TAPE_DIR})" >&2
  python3 - "$bin_path" "$run_dir" "$metrics_json" "$TAPE_DIR" "$MODE" "$REPLAY_TIMING" "${EXTRA_RELEASE_FLAGS[@]}" <<'PY'
import json
import os
import subprocess
import sys
import time

bin_path, run_dir, metrics_json, tape_dir, mode, timing = sys.argv[1:7]
extra_flags = sys.argv[7:]

cmd = [
    bin_path,
    "replay",
    "--run-dir", run_dir,
    "--tape-dir", tape_dir,
    "--replay-discipline", mode,
    "--mode", timing,
    "--json",
] + extra_flags

stdout_path = os.path.join(run_dir, "ab-stdout.log")
stderr_path = os.path.join(run_dir, "ab-stderr.log")

t0 = time.monotonic()
with open(stdout_path, "wb") as out_f, open(stderr_path, "wb") as err_f:
    proc = subprocess.Popen(cmd, stdout=out_f, stderr=err_f)
    _, status, rusage = os.wait4(proc.pid, 0)
wall_sec = max(0.0, time.monotonic() - t0)
exit_code = os.waitstatus_to_exitcode(status)
cpu_user = float(rusage.ru_utime)
cpu_sys = float(rusage.ru_stime)

payload = {
    "bin": bin_path,
    "run_dir": run_dir,
    "exit_code": exit_code,
    "wall_sec": wall_sec,
    "cpu_user_sec": cpu_user,
    "cpu_sys_sec": cpu_sys,
    "cpu_total_sec": cpu_user + cpu_sys,
    "max_rss_kb": int(rusage.ru_maxrss),
}
with open(metrics_json, "w", encoding="utf-8") as mf:
    json.dump(payload, mf, indent=2)

if exit_code != 0:
    sys.stderr.write(f"[tape-ab] ERROR: {bin_path} exited with code {exit_code}\n")
    if os.path.isfile(stderr_path):
        with open(stderr_path, "r", encoding="utf-8", errors="replace") as ef:
            tail = ef.read()[-4000:]
            if tail:
                sys.stderr.write(tail + "\n")
    sys.exit(exit_code)
PY
}

run_offline_bin "baseline" "$BASELINE_BIN" "$BASE_RUN_DIR" "$BASE_METRICS"
run_offline_bin "candidate" "$CANDIDATE_BIN" "$CAND_RUN_DIR" "$CAND_METRICS"

python3 - "$BASE_RUN_DIR" "$CAND_RUN_DIR" "$BASE_METRICS" "$CAND_METRICS" "$MODE" "$ALLOW_STRATEGY_DIFF" <<'PY'
import glob
import json
import math
import os
import re
import sys

base_dir, cand_dir, base_metrics_path, cand_metrics_path, mode, allow_diff_raw = sys.argv[1:7]
allow_strategy_diff = allow_diff_raw == "1"


def parse_int_wei(val):
    if val is None:
        return 0
    if isinstance(val, int):
        return val
    if isinstance(val, float):
        return int(val)
    s = str(val).strip()
    if not s:
        return 0
    if s.startswith(("0x", "0X")):
        return int(s, 16)
    return int(s)


def parse_float(val):
    if val is None:
        return None
    try:
        return float(val)
    except (TypeError, ValueError):
        return None


def quantile(sorted_vals, q):
    if not sorted_vals:
        return 0.0
    if len(sorted_vals) == 1:
        return sorted_vals[0]
    pos = (len(sorted_vals) - 1) * q
    lo = int(math.floor(pos))
    hi = int(math.ceil(pos))
    if lo == hi:
        return sorted_vals[lo]
    return sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * (pos - lo)


def load_frames(run_dir):
    """
    Indexes evaluated frames by `(stream, target_block, seq)` from `state-stream-frames*.jsonl`,
    merges authoritative settled profits/routes from `state-stream-shadow.jsonl` when present,
    and supplements latency & C12.3C-2 FirstEmit metrics from `live.log` (tolerating any unknown
    or absent future fields across C12.1.1 baseline and C12.3C-2 candidate).
    """
    frames = {}
    latencies_ms = []
    first_e2e_ms = []
    wave_upgrades_sum = 0
    preempted_after_emit_saved = 0

    seg_paths = sorted(glob.glob(os.path.join(run_dir, "state-stream-frames*.jsonl")))
    for path in seg_paths:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(rec, dict):
                    continue
                rtype = rec.get("type")
                if rtype not in ("evaluation", "frame_result", "completion", "wave", "frame"):
                    # Accept records carrying evaluation/outcome/winningWave fields even if type evolves
                    if "winningWave" not in rec and "outcome" not in rec and "evalOutcome" not in rec:
                        continue
                stream = (
                    rec.get("streamName")
                    or rec.get("stream")
                    or (rec.get("frame") or {}).get("streamName")
                    or "unknown"
                )
                seq = rec.get("seq")
                if seq is None and isinstance(rec.get("frame"), dict):
                    seq = rec["frame"].get("seq")
                target_block = rec.get("targetBlock")
                if target_block is None and isinstance(rec.get("frame"), dict):
                    target_block = rec["frame"].get("targetBlock")
                if target_block is None and rec.get("parentBlock") is not None:
                    target_block = int(rec["parentBlock"]) + 1
                if seq is None or target_block is None:
                    continue
                key = (str(stream), int(target_block), int(seq))

                # Only record completed evaluations (don't let raw ingress overwrite completion)
                winning = rec.get("winningWave") or rec.get("winning_wave") or {}
                if not isinstance(winning, dict):
                    winning = {}
                gross_wei = parse_int_wei(
                    winning.get("grossProfitWei")
                    or winning.get("bestGrossWei")
                    or rec.get("bestGrossWei")
                    or rec.get("grossProfitWei")
                    or rec.get("grossWei")
                )
                net_wei = parse_int_wei(
                    winning.get("netProfitWei")
                    or winning.get("netWei")
                    or rec.get("netProfitWei")
                    or rec.get("netWei")
                )
                edge_ids = (
                    winning.get("edgeIds")
                    or winning.get("winningEdgeIds")
                    or rec.get("winningEdgeIds")
                    or rec.get("routeEdgeIds")
                    or []
                )
                if isinstance(edge_ids, list):
                    route = "->".join(str(x) for x in edge_ids)
                else:
                    route = str(edge_ids or "")
                profitable = bool(
                    rec.get("profitable")
                    or (gross_wei > 0 and net_wei > 0)
                    or bool(winning)
                )
                total_ms = parse_float(
                    rec.get("totalMs")
                    or rec.get("evalMs")
                    or (rec.get("timings") or {}).get("totalMs")
                )
                is_eval_record = (
                    rtype != "frame"
                    or "outcome" in rec
                    or "evalOutcome" in rec
                    or bool(winning)
                    or total_ms is not None
                )
                if not is_eval_record and key in frames:
                    continue
                if total_ms is not None:
                    latencies_ms.append(total_ms)
                frames[key] = {
                    "profitable": profitable,
                    "route": route,
                    "best_gross_wei": gross_wei,
                    "net_wei": net_wei,
                    "total_ms": total_ms,
                }

    # Merge authoritative settled wave gross/net/route from `state-stream-shadow.jsonl` when present
    # (emitted identically by both C12.1.1 baseline and C12.3C-2 candidate for accepted waves).
    shadow_path = os.path.join(run_dir, "state-stream-shadow.jsonl")
    if os.path.isfile(shadow_path):
        with open(shadow_path, "r", encoding="utf-8", errors="replace") as sf:
            for line in sf:
                line = line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(rec, dict) or rec.get("accepted") is False:
                    continue
                stream = rec.get("streamName") or rec.get("stream")
                seq = rec.get("snapshotSeq")
                if seq is None:
                    seq = rec.get("seq")
                target_block = rec.get("targetBlock")
                if not stream or seq is None or target_block is None:
                    continue
                key = (str(stream), int(target_block), int(seq))
                gross_wei = parse_int_wei(
                    rec.get("grossProfitWeth")
                    or rec.get("grossProfitRaw")
                    or rec.get("grossProfitWei")
                )
                net_wei = parse_int_wei(rec.get("netProfitWei") or rec.get("netWei"))
                edge_ids = rec.get("edgeIds") or []
                route = "->".join(str(x) for x in edge_ids) if isinstance(edge_ids, list) else str(edge_ids or "")
                existing = frames.get(key)
                eval_ms = parse_float(rec.get("evalMs"))
                frames[key] = {
                    "profitable": True,
                    "route": route or (existing["route"] if existing else ""),
                    "best_gross_wei": gross_wei if gross_wei > 0 else (existing["best_gross_wei"] if existing else 0),
                    "net_wei": net_wei if net_wei > 0 else (existing["net_wei"] if existing else 0),
                    "total_ms": existing["total_ms"] if (existing and existing["total_ms"] is not None) else eval_ms,
                }

    # Supplement from live.log `[searcher/state-stream]` / `[searcher/eval]` lines if present
    live_log = os.path.join(run_dir, "live.log")
    kv_re = re.compile(r"([A-Za-z0-9_]+)=([^\s]+)")
    if os.path.isfile(live_log):
        with open(live_log, "r", encoding="utf-8", errors="replace") as lf:
            for line in lf:
                if "seq=" not in line or ("total=" not in line and "evalMs=" not in line):
                    continue
                kv = dict(kv_re.findall(line))
                stream = kv.get("stream") or kv.get("streamName")
                seq_s = kv.get("seq")
                tb_s = kv.get("targetBlock") or kv.get("target")
                if not (stream and seq_s and tb_s):
                    continue
                try:
                    key = (stream, int(tb_s), int(seq_s))
                except ValueError:
                    continue
                total_raw = kv.get("total") or kv.get("evalMs") or ""
                total_raw = total_raw.rstrip("ms")
                total_ms = parse_float(total_raw)
                if total_ms is not None:
                    latencies_ms.append(total_ms)
                fwh_raw = kv.get("firstWaveHop")
                fe2e_raw = kv.get("firstE2eUs")
                fwh = int(fwh_raw) if (fwh_raw is not None and fwh_raw.isdigit()) else 0
                fe2e_us = int(fe2e_raw) if (fe2e_raw is not None and fe2e_raw.isdigit()) else None
                if fwh > 0 and fe2e_us is not None:
                    first_e2e_ms.append(fe2e_us / 1000.0)
                elif fe2e_us is not None and fe2e_us > 0:
                    first_e2e_ms.append(fe2e_us / 1000.0)
                wu_raw = kv.get("waveUpgrades")
                if wu_raw is not None and wu_raw.isdigit():
                    wave_upgrades_sum += int(wu_raw)
                pae_raw = (kv.get("preemptedAfterEmit") or "").strip().lower()
                if pae_raw in ("1", "true", "yes"):
                    preempted_after_emit_saved += 1
                gross = parse_int_wei(
                    kv.get("bestGross") or kv.get("grossWei") or kv.get("bestGrossWei")
                )
                net = parse_int_wei(kv.get("netWei") or kv.get("netProfitWei"))
                outcome_str = kv.get("outcome", "")
                if key not in frames:
                    frames[key] = {
                        "profitable": (outcome_str == "profitable_opportunity") or (gross > 0 and net > 0),
                        "route": kv.get("route", ""),
                        "best_gross_wei": gross,
                        "net_wei": net,
                        "total_ms": total_ms,
                    }
                else:
                    if frames[key]["best_gross_wei"] == 0 and gross > 0:
                        frames[key]["best_gross_wei"] = gross
                    if outcome_str == "profitable_opportunity":
                        frames[key]["profitable"] = True

    latencies_ms.sort()
    first_e2e_ms.sort()
    return frames, latencies_ms, {
        "first_e2e_ms": first_e2e_ms,
        "wave_upgrades_sum": wave_upgrades_sum,
        "preempted_after_emit_saved": preempted_after_emit_saved,
    }


with open(base_metrics_path, "r", encoding="utf-8") as f:
    base_proc = json.load(f)
with open(cand_metrics_path, "r", encoding="utf-8") as f:
    cand_proc = json.load(f)

base_frames, base_lats, base_fe = load_frames(base_dir)
cand_frames, cand_lats, cand_fe = load_frames(cand_dir)

all_keys = sorted(set(base_frames.keys()) | set(cand_frames.keys()))
diff_frames = []
gross_diff_total = 0
net_diff_total = 0

for key in all_keys:
    b = base_frames.get(key)
    c = cand_frames.get(key)
    if b is None or c is None:
        diff_frames.append((key, b, c, "missing_frame"))
        continue
    if (
        b["profitable"] != c["profitable"]
        or b["route"] != c["route"]
        or b["best_gross_wei"] != c["best_gross_wei"]
        or b["net_wei"] != c["net_wei"]
    ):
        gross_diff_total += c["best_gross_wei"] - b["best_gross_wei"]
        net_diff_total += c["net_wei"] - b["net_wei"]
        diff_frames.append((key, b, c, "value_or_route_diff"))


def fmt_delta(base_v, cand_v, unit):
    diff = cand_v - base_v
    pct = ((diff / base_v) * 100.0) if base_v > 0 else 0.0
    return f"baseline={base_v:.3f}{unit} candidate={cand_v:.3f}{unit} delta={diff:+.3f}{unit} ({pct:+.2f}%)"


print("=== C12.1 Offline Tape A/B Comparison ===")
print(f"mode:               {mode}")
print(f"allow_strategy_diff:{allow_strategy_diff}")
print(f"frames_compared:    {len(all_keys)} (baseline={len(base_frames)}, candidate={len(cand_frames)})")
print(f"diff_frames:        {len(diff_frames)}")
print(f"net_gross_delta_wei:{gross_diff_total:+d}")
print(f"net_profit_delta_wei:{net_diff_total:+d}")
print(
    f"latency_p50:        {fmt_delta(quantile(base_lats, 0.50), quantile(cand_lats, 0.50), 'ms')}"
)
print(
    f"latency_p90:        {fmt_delta(quantile(base_lats, 0.90), quantile(cand_lats, 0.90), 'ms')}"
)
print(
    f"latency_max:        {fmt_delta(quantile(base_lats, 1.00), quantile(cand_lats, 1.00), 'ms')}"
)
print(f"wall_time:          {fmt_delta(base_proc['wall_sec'], cand_proc['wall_sec'], 's')}")
print(f"cpu_time:           {fmt_delta(base_proc['cpu_total_sec'], cand_proc['cpu_total_sec'], 's')}")
print(
    f"max_rss_kb:         baseline={base_proc['max_rss_kb']} candidate={cand_proc['max_rss_kb']} delta={cand_proc['max_rss_kb'] - base_proc['max_rss_kb']:+d}"
)
if base_fe["first_e2e_ms"] or cand_fe["first_e2e_ms"]:
    b_p50 = f"{quantile(base_fe['first_e2e_ms'], 0.50):.3f}ms" if base_fe["first_e2e_ms"] else "n/a"
    c_p50 = f"{quantile(cand_fe['first_e2e_ms'], 0.50):.3f}ms" if cand_fe["first_e2e_ms"] else "n/a"
    b_p90 = f"{quantile(base_fe['first_e2e_ms'], 0.90):.3f}ms" if base_fe["first_e2e_ms"] else "n/a"
    c_p90 = f"{quantile(cand_fe['first_e2e_ms'], 0.90):.3f}ms" if cand_fe["first_e2e_ms"] else "n/a"
    print(f"first_e2e_p50:      baseline={b_p50} candidate={c_p50}")
    print(f"first_e2e_p90:      baseline={b_p90} candidate={c_p90}")
    print(
        f"wave_upgrades:      baseline={base_fe['wave_upgrades_sum']} candidate={cand_fe['wave_upgrades_sum']} "
        f"| preempted_after_emit_saved: baseline={base_fe['preempted_after_emit_saved']} candidate={cand_fe['preempted_after_emit_saved']}"
    )

if diff_frames:
    print("\n--- Diff Frames Only ---")
    for (stream, tb, seq), b, c, kind in diff_frames:
        b_desc = (
            "MISSING"
            if b is None
            else f"prof={b['profitable']} gross={b['best_gross_wei']} net={b['net_wei']} route={b['route']}"
        )
        c_desc = (
            "MISSING"
            if c is None
            else f"prof={c['profitable']} gross={c['best_gross_wei']} net={c['net_wei']} route={c['route']}"
        )
        d_gross = (c["best_gross_wei"] - b["best_gross_wei"]) if (b and c) else 0
        d_net = (c["net_wei"] - b["net_wei"]) if (b and c) else 0
        print(
            f"  ({stream}, target_block={tb}, seq={seq}) [{kind}] "
            f"base=[{b_desc}] cand=[{c_desc}] dGrossWei={d_gross:+d} dNetWei={d_net:+d}"
        )

if diff_frames and not allow_strategy_diff:
    print(
        f"\nFAIL: {len(diff_frames)} frame(s) differed (strict 0-wei assertion; pass --allow-strategy-diff for intentional strategy changes).",
        file=sys.stderr,
    )
    sys.exit(1)

print("\nPASS: offline A/B tape comparison completed cleanly.")
PY
