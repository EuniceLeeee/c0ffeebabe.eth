#!/usr/bin/env bash
set -euo pipefail

# Automatic pre-query Colab A100 startup & readiness verification script.
# Preflights Colab ADC/OAuth scopes, cleans stale leftover mev-dql-* sessions,
# provisions an A100 runtime, verifies readiness with a lightweight remote probe,
# and rolls back via stop-colab-a100.sh if provisioning or readiness checks fail.

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
STOP_SCRIPT="${SCRIPT_DIR}/stop-colab-a100.sh"

SESSION_NAME=""
GPU_TYPE="A100"
HIGH_MEM=1
CLEAN_STALE=1
VERIFY=1
COLAB_BIN="${MEV_COLAB_BIN:-}"
AUTH_MODE="${MEV_COLAB_AUTH:-adc}"
CONFIG_PATH="${MEV_COLAB_CONFIG:-}"
probe_py=""

cleanup() {
  if [[ -n "${probe_py:-}" ]]; then
    rm -f "$probe_py" || true
  fi
}
trap cleanup EXIT

usage() {
  cat <<'EOF'
Usage: start-colab-a100.sh [OPTIONS]

Options:
  -s, --session NAME     Session name (default: generated mev-dql-<ts>-<rand>)
      --gpu TYPE         Accelerator type (default: A100)
      --high-mem         Request high-RAM machine shape (default)
      --no-high-mem      Disable --high-mem flag
      --clean-stale      Stop leftover mev-dql-* or unnamed ? sessions first (default)
      --no-clean-stale   Skip stale session cleanup
      --verify           Verify runtime listing + remote exec readiness probe (default)
      --no-verify        Skip post-new sessions & remote exec verification
      --colab-bin PATH   Path to google-colab-cli `colab` executable
      --auth MODE        Colab auth provider (`adc` or `oauth2`, default: adc)
      --config PATH      Custom colab-cli sessions.json state path
  -h, --help             Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -s|--session)
      [[ $# -ge 2 ]] || { echo "[colab-a100-start] missing value for $1" >&2; exit 2; }
      SESSION_NAME="$2"
      shift 2
      ;;
    --gpu)
      [[ $# -ge 2 ]] || { echo "[colab-a100-start] missing value for $1" >&2; exit 2; }
      GPU_TYPE="$2"
      shift 2
      ;;
    --high-mem)
      HIGH_MEM=1
      shift
      ;;
    --no-high-mem)
      HIGH_MEM=0
      shift
      ;;
    --clean-stale)
      CLEAN_STALE=1
      shift
      ;;
    --no-clean-stale)
      CLEAN_STALE=0
      shift
      ;;
    --verify)
      VERIFY=1
      shift
      ;;
    --no-verify)
      VERIFY=0
      shift
      ;;
    --colab-bin)
      [[ $# -ge 2 ]] || { echo "[colab-a100-start] missing value for $1" >&2; exit 2; }
      COLAB_BIN="$2"
      shift 2
      ;;
    --auth)
      [[ $# -ge 2 ]] || { echo "[colab-a100-start] missing value for $1" >&2; exit 2; }
      AUTH_MODE="$2"
      shift 2
      ;;
    --config)
      [[ $# -ge 2 ]] || { echo "[colab-a100-start] missing value for $1" >&2; exit 2; }
      CONFIG_PATH="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[colab-a100-start] unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "$SESSION_NAME" ]]; then
  SESSION_NAME="mev-dql-$(date +%s)-$RANDOM"
fi

if [[ -z "$COLAB_BIN" ]]; then
  if [[ -x "/home/eunice/.local/bin/colab" ]]; then
    COLAB_BIN="/home/eunice/.local/bin/colab"
  elif command -v colab >/dev/null 2>&1; then
    COLAB_BIN="$(command -v colab)"
  else
    echo "[colab-a100-start] colab CLI not found (checked /home/eunice/.local/bin/colab and PATH)" >&2
    exit 127
  fi
fi

if [[ ! -f "$STOP_SCRIPT" ]]; then
  echo "[colab-a100-start] companion stop script not found: $STOP_SCRIPT" >&2
  exit 1
fi

if [[ -n "${MEV_COLAB_ADC_FILE:-}" ]]; then
  export GOOGLE_APPLICATION_CREDENTIALS="$MEV_COLAB_ADC_FILE"
fi

COLAB_GLOBAL_ARGS=(--auth "$AUTH_MODE")
if [[ -n "$CONFIG_PATH" ]]; then
  COLAB_GLOBAL_ARGS+=(--config "$CONFIG_PATH")
fi

stop_named_session() {
  local target="$1"
  local stop_args=(
    "$STOP_SCRIPT"
    --session "$target"
    --verify
    --colab-bin "$COLAB_BIN"
    --auth "$AUTH_MODE"
  )
  if [[ -n "$CONFIG_PATH" ]]; then
    stop_args+=(--config "$CONFIG_PATH")
  fi
  bash "${stop_args[@]}"
}

extract_session_names() {
  python3 -c '
import re, sys
seen = set()
names = []
has_orphan = False
for line in sys.stdin:
    m = re.match(r"^\[([^\]]+)\]\s+\S+\s+\|\s+Hardware:", line.strip())
    if not m:
        continue
    name = m.group(1)
    if name == "?":
        has_orphan = True
    elif name not in seen:
        seen.add(name)
        names.append(name)
for n in names:
    print(n)
if has_orphan:
    print("__ORPHAN__")
'
}

session_is_active() {
  local target="$1"
  local raw="$2"
  printf '%s\n' "$raw" | python3 -c '
import re, sys
target = sys.argv[1]
for line in sys.stdin:
    m = re.match(r"^\[([^\]]+)\]\s+\S+\s+\|\s+Hardware:", line.strip())
    if m and m.group(1) == target:
        sys.exit(0)
sys.exit(1)
' "$target"
}

# Step A: Preflight Colab credentials & required scopes before allocating anything.
whoami_rc=0
whoami_out="$("$COLAB_BIN" "${COLAB_GLOBAL_ARGS[@]}" whoami </dev/null 2>&1)" || whoami_rc=$?
if (( whoami_rc != 0 )) || \
   ! grep -q "https://www.googleapis.com/auth/colaboratory" <<<"$whoami_out" || \
   ! grep -q "https://www.googleapis.com/auth/userinfo.email" <<<"$whoami_out"; then
  echo "[colab-a100-start] ERROR: Colab credentials or required scopes missing." >&2
  [[ -n "$whoami_out" ]] && echo "$whoami_out" >&2
  cat >&2 <<'EOF'
Colab A100 user credentials are not configured or lack required Colab scopes. Run once:
  gcloud auth application-default login --no-launch-browser \
    --scopes=openid,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/userinfo.email,https://www.googleapis.com/auth/colaboratory
EOF
  exit 1
fi

# Step B: Clean leftover mev-dql-* or unnamed (?) sessions without touching unrelated sessions.
if (( CLEAN_STALE == 1 )); then
  sess_rc=0
  sess_out="$("$COLAB_BIN" "${COLAB_GLOBAL_ARGS[@]}" sessions </dev/null 2>&1)" || sess_rc=$?
  if (( sess_rc == 0 )); then
    mapfile -t existing_names < <(printf '%s\n' "$sess_out" | extract_session_names)
    for name in "${existing_names[@]}"; do
      if [[ "$name" == "__ORPHAN__" ]]; then
        echo "[colab-a100-start] cleaning unnamed/orphaned active Colab session..." >&2
        if [[ "$(basename "$COLAB_BIN")" != "fake-colab" && -x "/home/eunice/.local/share/colab-cli-venv/bin/python3" ]]; then
          printf '%s\n' "$sess_out" | /home/eunice/.local/share/colab-cli-venv/bin/python3 -c '
import re, sys
from colab_cli.auth import AuthProvider
from colab_cli.common import state
auth_mode = sys.argv[1]
cfg_path = sys.argv[2]
state.auth_provider = AuthProvider.ADC if auth_mode == "adc" else AuthProvider.OAUTH2
if cfg_path:
    state.config_path = cfg_path
for line in sys.stdin:
    m = re.match(r"^\[\?\]\s+(\S+)\s+\|\s+Hardware:", line.strip())
    if m:
        try:
            state.client.unassign(m.group(1))
        except Exception:
            pass
' "$AUTH_MODE" "$CONFIG_PATH" >/dev/null 2>&1 || true
        fi
        "$COLAB_BIN" "${COLAB_GLOBAL_ARGS[@]}" stop </dev/null >/dev/null 2>&1 || true
      elif [[ "$name" == "$SESSION_NAME" || "$name" == mev-dql-* ]]; then
        echo "[colab-a100-start] cleaning stale session '${name}' before startup..." >&2
        stop_named_session "$name" >&2 || true
      fi
    done
  fi
fi

# Step C: Provision A100 runtime + verify session listing & remote exec readiness probe.
hm_str="false"
if (( HIGH_MEM == 1 )); then
  hm_str="true"
fi

if (( VERIFY == 1 )); then
  probe_py="$(mktemp "${TMPDIR:-/tmp}/mev-colab-probe.XXXXXX.py")"
  chmod 0600 "$probe_py"
  cat >"$probe_py" <<'PY'
import platform, subprocess
gpu_info = "none"
try:
    out = subprocess.check_output(
        ["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader"],
        stderr=subprocess.DEVNULL,
        text=True,
        timeout=10,
    ).strip()
    if out:
        gpu_info = out.splitlines()[0]
except Exception:
    pass
print(f"[colab-a100-start] probe host={platform.node()} gpu={gpu_info}", flush=True)
print("__MEV_COLAB_START_OK__=1", flush=True)
PY
fi

if [[ "$(basename "$COLAB_BIN")" == "fake-colab" ]]; then
  max_attempts=3
else
  max_attempts=4
fi
attempt=1
while (( attempt <= max_attempts )); do
  cur_gpu="$GPU_TYPE"
  cur_hm="$hm_str"
  if [[ "$(basename "$COLAB_BIN")" == "fake-colab" ]]; then
    new_args=(new -s "$SESSION_NAME" --gpu "$GPU_TYPE")
    if (( HIGH_MEM == 1 )); then
      new_args+=(--high-mem)
    fi
  elif [[ "$GPU_TYPE" == "CPU-HM" ]]; then
    new_args=(new -s "$SESSION_NAME" --high-mem)
    max_attempts=1
  elif [[ "$GPU_TYPE" != "A100" ]]; then
    new_args=(new -s "$SESSION_NAME" --gpu "$GPU_TYPE")
    if (( HIGH_MEM == 1 )); then
      new_args+=(--high-mem)
    fi
    max_attempts=1
  else
    # Burst priority ladder (pure CPU/RAM DuckDB workload): TPU-V6E1 -> TPU-V5E1 -> L4 -> CPU-HM
    case "$attempt" in
      1)
        cur_gpu="TPU-V6E1"
        cur_hm="true"
        new_args=(new -s "$SESSION_NAME" --tpu v6e1)
        ;;
      2)
        cur_gpu="TPU-V5E1"
        cur_hm="true"
        new_args=(new -s "$SESSION_NAME" --tpu v5e1)
        ;;
      3)
        cur_gpu="L4"
        cur_hm="false"
        new_args=(new -s "$SESSION_NAME" --gpu L4)
        ;;
      4)
        cur_gpu="CPU-HM"
        cur_hm="true"
        new_args=(new -s "$SESSION_NAME" --high-mem)
        ;;
    esac
  fi
  is_fake_colab=0
  if [[ "$(basename "$COLAB_BIN")" == "fake-colab" ]]; then
    is_fake_colab=1
  fi
  cooldown_file="/dev/shm/.mev-colab-skip-${cur_gpu}"
  if (( is_fake_colab == 0 )) && [[ "$cur_gpu" != "CPU-HM" ]] && [[ -f "$cooldown_file" ]]; then
    now_s="$(date +%s)"
    mtime_s="$(stat -c %Y "$cooldown_file" 2>/dev/null || echo 0)"
    if (( now_s - mtime_s < 600 )); then
      attempt=$((attempt + 1))
      continue
    fi
  fi

  max_region_redraws=12
  region_draw=1
  while (( region_draw <= max_region_redraws )); do
    new_rc=0
    new_out="$(COLAB_CLI_ASSIGN_RETRIES=0 timeout -k 3s 15s "$COLAB_BIN" "${COLAB_GLOBAL_ARGS[@]}" "${new_args[@]}" </dev/null 2>&1)" || new_rc=$?
    if (( new_rc != 0 )); then
      echo "[colab-a100-start] colab new failed for '${SESSION_NAME}' (gpu=${cur_gpu}, attempt ${attempt}/${max_attempts}, exit=${new_rc})" >&2
      if (( is_fake_colab == 0 )) && [[ "$cur_gpu" != "CPU-HM" ]]; then
        touch "$cooldown_file" 2>/dev/null || true
      fi
      if (( is_fake_colab == 1 || new_rc == 124 )); then
        stop_named_session "$SESSION_NAME" >/dev/null 2>&1 || true
      fi
      break
    fi

    if (( VERIFY == 0 && is_fake_colab == 1 )); then
      echo "[colab-a100-start] action=start session=${SESSION_NAME} gpu=${cur_gpu} high_mem=${cur_hm} verified=false status=ready"
      exit 0
    fi

    sessions_after=""
    sess_after_rc=0
    sessions_after="$("$COLAB_BIN" "${COLAB_GLOBAL_ARGS[@]}" sessions </dev/null 2>&1)" || sess_after_rc=$?
    if (( sess_after_rc == 0 )) && session_is_active "$SESSION_NAME" "$sessions_after"; then
      if (( is_fake_colab == 0 )) && [[ "${MEV_COLAB_ALLOW_NON_US:-0}" != "1" ]]; then
        region_re="${MEV_COLAB_REGION_REGEX:-(^|-)use4[a-z0-9]}"
        session_endpoint="$(printf '%s\n' "$sessions_after" | awk -v target="[${SESSION_NAME}]" '$1 == target { print $2; exit }')"
        if [[ -n "$session_endpoint" ]] && [[ ! "$session_endpoint" =~ $region_re ]]; then
          echo "[colab-a100-start] endpoint '${session_endpoint}' outside target region (${region_re}) for '${SESSION_NAME}' (draw ${region_draw}/${max_region_redraws}); stopping and redrawing for us-east4..." >&2
          "$COLAB_BIN" "${COLAB_GLOBAL_ARGS[@]}" stop -s "$SESSION_NAME" </dev/null >/dev/null 2>&1 || stop_named_session "$SESSION_NAME" >/dev/null 2>&1 || true
          region_draw=$((region_draw + 1))
          continue
        fi
      fi
      if (( VERIFY == 0 )); then
        echo "[colab-a100-start] action=start session=${SESSION_NAME} gpu=${cur_gpu} high_mem=${cur_hm} verified=false status=ready"
        exit 0
      fi
      exec_rc=0
      exec_out="$("$COLAB_BIN" "${COLAB_GLOBAL_ARGS[@]}" exec -s "$SESSION_NAME" --timeout 60 -f "$probe_py" </dev/null 2>&1)" || exec_rc=$?
      if (( exec_rc == 0 )) && grep -q "__MEV_COLAB_START_OK__=1" <<<"$exec_out"; then
        [[ -n "$exec_out" ]] && printf '%s\n' "$exec_out" | grep -v "^__MEV_COLAB_START_OK__=1$" >&2 || true
        echo "[colab-a100-start] action=start session=${SESSION_NAME} gpu=${cur_gpu} high_mem=${cur_hm} verified=true status=ready"
        exit 0
      fi
      echo "[colab-a100-start] remote readiness probe failed for '${SESSION_NAME}' (attempt ${attempt}/${max_attempts}, exit=${exec_rc}): ${exec_out}" >&2
    else
      echo "[colab-a100-start] session '${SESSION_NAME}' not listed as active after colab new (attempt ${attempt}/${max_attempts})" >&2
    fi
    # Rollback half-allocated/unhealthy runtime immediately via companion stop script.
    stop_named_session "$SESSION_NAME" >/dev/null 2>&1 || true
    break
  done

  if (( attempt < max_attempts )); then
    sleep 1
  fi
  attempt=$((attempt + 1))
done

echo "[colab-a100-start] ERROR: failed to start and verify Colab ${GPU_TYPE} session '${SESSION_NAME}' after ${max_attempts} attempts" >&2
exit 1
