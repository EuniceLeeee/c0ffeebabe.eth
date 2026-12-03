#!/usr/bin/env bash
set -euo pipefail

# Standalone daily Colab us-east4 CPU-HM warm-pool service controller.
# Decoupled from acceptance/query workflows: maintains 3 warm CPU-HM instances
# in us-east4 (`use4*`), immediately closes non-use4 draws, backs off 1m..5m on
# rate limits, pre-installs Node.js + DuckDB + /content/parquet-cache, and sends
# periodic zero-load heartbeats so jobs with >= 2 ready machines never provision VMs.

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
LISTENER_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
POOL_DIR="${MEV_COLAB_WARM_POOL_DIR:-/opt/mev-cloud/colab-pool}"
PID_FILE="${POOL_DIR}/warm-pool-daemon.pid"
LOG_FILE="${POOL_DIR}/warm-pool-daemon.log"
STATE_FILE="${MEV_COLAB_WARM_POOL_STATE_FILE:-${POOL_DIR}/pool-state.json}"

cmd="${1:-status}"
shift || true

run_ts_entry() {
  local subcmd="$1"
  shift || true
  if [[ -f "${LISTENER_DIR}/dist/searcher/colab-warm-pool.js" ]]; then
    node "${LISTENER_DIR}/dist/searcher/colab-warm-pool.js" "$subcmd" --state-file "$STATE_FILE" "$@"
  else
    (cd "$LISTENER_DIR" && npx tsx src/searcher/colab-warm-pool.ts "$subcmd" --state-file "$STATE_FILE" "$@")
  fi
}

daemon_is_running() {
  if [[ -f "$PID_FILE" ]]; then
    local pid
    pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      return 0
    fi
  fi
  return 1
}

case "$cmd" in
  start-daemon)
    mkdir -p "$POOL_DIR"
    if daemon_is_running; then
      echo "[colab-warm-pool] daemon already running (pid=$(cat "$PID_FILE"))"
      exit 0
    fi
    if [[ -f "${LISTENER_DIR}/dist/searcher/colab-warm-pool.js" ]]; then
      nohup node "${LISTENER_DIR}/dist/searcher/colab-warm-pool.js" daemon --state-file "$STATE_FILE" "$@" >>"$LOG_FILE" 2>&1 </dev/null &
    else
      (
        cd "$LISTENER_DIR"
        nohup npx tsx src/searcher/colab-warm-pool.ts daemon --state-file "$STATE_FILE" "$@" >>"$LOG_FILE" 2>&1 </dev/null &
        echo $! >"$PID_FILE"
      )
      echo "[colab-warm-pool] started background daemon (pid=$(cat "$PID_FILE"), log=${LOG_FILE})"
      exit 0
    fi
    echo $! >"$PID_FILE"
    echo "[colab-warm-pool] started background daemon (pid=$(cat "$PID_FILE"), log=${LOG_FILE})"
    ;;
  stop-daemon)
    if daemon_is_running; then
      pid="$(cat "$PID_FILE")"
      kill "$pid" 2>/dev/null || true
      rm -f "$PID_FILE"
      echo "[colab-warm-pool] stopped daemon pid=${pid} (warm VMs left running; pass 'shutdown-all' to terminate VMs)"
    else
      rm -f "$PID_FILE"
      echo "[colab-warm-pool] daemon is not running"
    fi
    ;;
  shutdown-all)
    "$0" stop-daemon || true
    run_ts_entry stop-all "$@"
    ;;
  daemon|once|status|stop-all)
    mkdir -p "$POOL_DIR"
    run_ts_entry "$cmd" "$@"
    ;;
  *)
    echo "Usage: $(basename "$0") {start-daemon|stop-daemon|shutdown-all|daemon|once|status|stop-all} [options]" >&2
    exit 2
    ;;
esac
