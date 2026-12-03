#!/usr/bin/env bash
set -euo pipefail

# Guaranteed Colab A100 runtime shutdown & verification script.
# Releases remote Colab VM resources after DQL queries finish (or via manual/cron cleanup)
# and verifies via `colab sessions` that the target runtime is no longer assigned.

SESSION_NAME=""
STOP_ALL=0
INCLUDE_WARM_POOL=0
VERIFY=1
COLAB_BIN="${MEV_COLAB_BIN:-}"
AUTH_MODE="${MEV_COLAB_AUTH:-adc}"
CONFIG_PATH="${MEV_COLAB_CONFIG:-}"

usage() {
  cat <<'EOF'
Usage: stop-colab-a100.sh [OPTIONS]

Options:
  -s, --session NAME       Stop a specific Colab session name
      --all                Stop all ephemeral Colab sessions (preserves mev-pool-* warm pool)
      --include-warm-pool  Also stop mev-pool-* daily warm pool sessions in --all mode
      --verify             Verify session absence via `colab sessions` (default)
      --no-verify          Skip post-stop `colab sessions` verification
      --colab-bin PATH     Path to google-colab-cli `colab` executable
      --auth MODE          Colab auth provider (`adc` or `oauth2`, default: adc)
      --config PATH        Custom colab-cli sessions.json state path
  -h, --help               Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -s|--session)
      [[ $# -ge 2 ]] || { echo "[colab-a100-stop] missing value for $1" >&2; exit 2; }
      SESSION_NAME="$2"
      shift 2
      ;;
    --all)
      STOP_ALL=1
      shift
      ;;
    --include-warm-pool)
      INCLUDE_WARM_POOL=1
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
      [[ $# -ge 2 ]] || { echo "[colab-a100-stop] missing value for $1" >&2; exit 2; }
      COLAB_BIN="$2"
      shift 2
      ;;
    --auth)
      [[ $# -ge 2 ]] || { echo "[colab-a100-stop] missing value for $1" >&2; exit 2; }
      AUTH_MODE="$2"
      shift 2
      ;;
    --config)
      [[ $# -ge 2 ]] || { echo "[colab-a100-stop] missing value for $1" >&2; exit 2; }
      CONFIG_PATH="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[colab-a100-stop] unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "$SESSION_NAME" ]]; then
  STOP_ALL=1
fi

if [[ -n "$SESSION_NAME" && "$STOP_ALL" -eq 1 ]]; then
  echo "[colab-a100-stop] cannot combine --session and --all" >&2
  exit 2
fi

if [[ -z "$COLAB_BIN" ]]; then
  if [[ -x "/home/eunice/.local/bin/colab" ]]; then
    COLAB_BIN="/home/eunice/.local/bin/colab"
  elif command -v colab >/dev/null 2>&1; then
    COLAB_BIN="$(command -v colab)"
  else
    echo "[colab-a100-stop] colab CLI not found (checked /home/eunice/.local/bin/colab and PATH)" >&2
    exit 127
  fi
fi

if [[ -n "${MEV_COLAB_ADC_FILE:-}" ]]; then
  export GOOGLE_APPLICATION_CREDENTIALS="$MEV_COLAB_ADC_FILE"
fi

COLAB_GLOBAL_ARGS=(--auth "$AUTH_MODE")
if [[ -n "$CONFIG_PATH" ]]; then
  COLAB_GLOBAL_ARGS+=(--config "$CONFIG_PATH")
fi

list_sessions_raw() {
  "$COLAB_BIN" "${COLAB_GLOBAL_ARGS[@]}" sessions </dev/null 2>&1
}

extract_session_names() {
  python3 -c '
import re, sys
include_warm = sys.argv[1] == "1"
seen = set()
names = []
has_orphan = False
for line in sys.stdin:
    line = line.strip()
    # Format from colab_cli: "[name] endpoint | Hardware: X | Shape: Y | Variant: Z"
    m = re.match(r"^\[([^\]]+)\]\s+\S+\s+\|\s+Hardware:", line)
    if not m:
        continue
    name = m.group(1)
    if name == "?":
        has_orphan = True
    elif not include_warm and name.startswith("mev-pool-"):
        continue
    elif name not in seen:
        seen.add(name)
        names.append(name)
for n in names:
    print(n)
if has_orphan:
    print("__ORPHAN__")
' "$INCLUDE_WARM_POOL"
}

session_is_active() {
  local target="$1"
  local raw="$2"
  printf '%s\n' "$raw" | python3 -c '
import re, sys
target = sys.argv[1]
include_warm = sys.argv[2] == "1"
for line in sys.stdin:
    m = re.match(r"^\[([^\]]+)\]\s+\S+\s+\|\s+Hardware:", line.strip())
    if not m:
        continue
    name = m.group(1)
    if target == "__ANY__":
        if not include_warm and name.startswith("mev-pool-"):
            continue
        sys.exit(0)
    elif name == target:
        sys.exit(0)
sys.exit(1)
' "$target" "$INCLUDE_WARM_POOL"
}

run_stop_for_name() {
  local target="$1"
  "$COLAB_BIN" "${COLAB_GLOBAL_ARGS[@]}" stop -s "$target" </dev/null
}

if [[ "$STOP_ALL" -eq 0 ]]; then
  attempt=1
  max_attempts=3
  while (( attempt <= max_attempts )); do
    stop_rc=0
    run_stop_for_name "$SESSION_NAME" || stop_rc=$?
    if [[ "$VERIFY" -eq 0 ]]; then
      if (( stop_rc == 0 )); then
        echo "[colab-a100-stop] action=stop session=${SESSION_NAME} verified=false status=terminated"
        exit 0
      fi
      if (( attempt == max_attempts )); then
        echo "[colab-a100-stop] ERROR: colab stop failed for '${SESSION_NAME}' (exit=${stop_rc})" >&2
        exit "$stop_rc"
      fi
    else
      sessions_rc=0
      sessions_out="$(list_sessions_raw)" || sessions_rc=$?
      if (( sessions_rc == 0 )) && ! session_is_active "$SESSION_NAME" "$sessions_out" && (( stop_rc == 0 )); then
        echo "[colab-a100-stop] action=stop session=${SESSION_NAME} verified=true status=terminated"
        exit 0
      fi
      if (( sessions_rc == 0 )) && ! session_is_active "$SESSION_NAME" "$sessions_out" && (( attempt == max_attempts )); then
        echo "[colab-a100-stop] WARN: colab stop returned exit=${stop_rc}, but session '${SESSION_NAME}' is absent in colab sessions" >&2
        echo "[colab-a100-stop] action=stop session=${SESSION_NAME} verified=true status=terminated"
        exit 0
      fi
    fi
    if (( attempt < max_attempts )); then
      echo "[colab-a100-stop] session ${SESSION_NAME} stop/verify incomplete after attempt ${attempt}/${max_attempts}; retrying..." >&2
      sleep 1
    fi
    attempt=$((attempt + 1))
  done

  echo "[colab-a100-stop] ERROR: session '${SESSION_NAME}' remained active or stop failed after ${max_attempts} attempts" >&2
  exit 1
fi

# --all mode
attempt=1
max_attempts=3
while (( attempt <= max_attempts )); do
  sessions_out="$(list_sessions_raw)"
  mapfile -t active_names < <(printf '%s\n' "$sessions_out" | extract_session_names)

  if [[ "${#active_names[@]}" -eq 0 ]]; then
    if [[ "$attempt" -eq 1 ]]; then
      echo "[colab-a100-stop] action=stop session=all verified=$([[ "$VERIFY" -eq 1 ]] && echo true || echo false) status=none_active"
    else
      echo "[colab-a100-stop] action=stop session=all verified=true status=terminated"
    fi
    exit 0
  fi

  for name in "${active_names[@]}"; do
    if [[ "$name" == "__ORPHAN__" ]]; then
      echo "[colab-a100-stop] stopping unnamed/orphaned active session..." >&2
      if [[ "$(basename "$COLAB_BIN")" != "fake-colab" && -x "/home/eunice/.local/share/colab-cli-venv/bin/python3" ]]; then
        printf '%s\n' "$sessions_out" | /home/eunice/.local/share/colab-cli-venv/bin/python3 -c '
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
      "$COLAB_BIN" "${COLAB_GLOBAL_ARGS[@]}" stop </dev/null || true
    else
      run_stop_for_name "$name" || true
    fi
  done

  if [[ "$VERIFY" -eq 0 ]]; then
    echo "[colab-a100-stop] action=stop session=all verified=false status=terminated"
    exit 0
  fi

  sessions_after="$(list_sessions_raw)"
  if ! session_is_active "__ANY__" "$sessions_after"; then
    echo "[colab-a100-stop] action=stop session=all verified=true status=terminated"
    exit 0
  fi

  if (( attempt < max_attempts )); then
    echo "[colab-a100-stop] active session(s) still present after attempt ${attempt}/${max_attempts}; retrying..." >&2
    sleep 1
  fi
  attempt=$((attempt + 1))
done

echo "[colab-a100-stop] ERROR: one or more Colab sessions remained active after ${max_attempts} stop attempts" >&2
exit 1
