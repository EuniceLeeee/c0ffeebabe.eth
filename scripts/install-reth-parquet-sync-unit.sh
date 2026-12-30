#!/usr/bin/env bash
# Safe installer for mev-parquet-daily-sync.service:
# Migrates daily GCS Parquet archive sync from the deleted TS sql-incremental-window-cli.ts
# (BigQuery) to the unified local-Reth Python exporter (scripts/reth_exporter.py sync-parquet).
#
# Usage:
#   scripts/install-reth-parquet-sync-unit.sh --dry-run
#   scripts/install-reth-parquet-sync-unit.sh --apply
#   scripts/install-reth-parquet-sync-unit.sh --rollback
#
# Optional overrides (for testing or custom deployments):
#   --unit-path PATH       (default: /etc/systemd/system/mev-parquet-daily-sync.service)
#   --backup-path PATH     (default: <unit-path>.bak-pre-reth-exporter)
#   --repo-dir DIR         (default: /opt/mev-cloud/work/json-all-contlive-r3)
#   --parquet-store URI    (default: gs://contract_yoyo_use4/mev-parquet-store/eth-mainnet-raw)
#   --reth-rpc URL         (default: http://127.0.0.1:8545)
#   --head-offset N        (default: 64)
set -euo pipefail

MODE=""
UNIT_PATH="/etc/systemd/system/mev-parquet-daily-sync.service"
BACKUP_PATH=""
REPO_DIR="/opt/mev-cloud/work/json-all-contlive-r3"
PARQUET_STORE="gs://contract_yoyo_use4/mev-parquet-store/eth-mainnet-raw"
RETH_RPC="http://127.0.0.1:8545"
HEAD_OFFSET="64"
NO_SYSTEMCTL="0"

usage() {
  cat <<'EOF'
Usage: install-reth-parquet-sync-unit.sh (--dry-run | --apply | --rollback) [options]

Modes:
  --dry-run              Render proposed unit file and diff against current unit without modifying anything
  --apply                Back up existing unit, install updated unit, daemon-reload, and verify
  --rollback             Restore unit from backup and daemon-reload

Options:
  --unit-path PATH       Systemd service unit path (default: /etc/systemd/system/mev-parquet-daily-sync.service)
  --backup-path PATH     Backup path (default: <unit-path>.bak-pre-reth-exporter)
  --repo-dir DIR         Production checkout path (default: /opt/mev-cloud/work/json-all-contlive-r3)
  --parquet-store URI    GCS Parquet store URI (default: gs://contract_yoyo_use4/mev-parquet-store/eth-mainnet-raw)
  --reth-rpc URL         Loopback Reth RPC URL (default: http://127.0.0.1:8545)
  --head-offset N        Head offset blocks behind tip (default: 64)
  --no-systemctl         Skip systemctl daemon-reload / verify (for isolated temp-dir tests only)
  -h, --help             Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) MODE="dry-run"; shift ;;
    --apply) MODE="apply"; shift ;;
    --rollback) MODE="rollback"; shift ;;
    --unit-path) UNIT_PATH="$2"; shift 2 ;;
    --backup-path) BACKUP_PATH="$2"; shift 2 ;;
    --repo-dir) REPO_DIR="$2"; shift 2 ;;
    --parquet-store) PARQUET_STORE="$2"; shift 2 ;;
    --reth-rpc) RETH_RPC="$2"; shift 2 ;;
    --head-offset) HEAD_OFFSET="$2"; shift 2 ;;
    --no-systemctl) NO_SYSTEMCTL="1"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ -z "$MODE" ]]; then
  echo "Error: specify one of --dry-run, --apply, or --rollback" >&2
  usage >&2
  exit 2
fi

if [[ -z "$BACKUP_PATH" ]]; then
  BACKUP_PATH="${UNIT_PATH}.bak-pre-reth-exporter"
fi

# Enforce loopback-only Reth RPC URL before generating unit
if [[ ! "$RETH_RPC" =~ ^https?://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?(/.*)?$ ]]; then
  echo "Error: --reth-rpc must be a loopback URL (got: $RETH_RPC)" >&2
  exit 2
fi

render_unit() {
  cat <<EOF
[Unit]
Description=Daily local-Reth incremental Ethereum trace sync to gs://contract_yoyo_use4 Parquet store
After=network-online.target reth.service
Wants=network-online.target reth.service

[Service]
Type=oneshot
User=eunice
Group=eunice
WorkingDirectory=${REPO_DIR}
Environment=HOME=/home/eunice
Environment=PATH=/home/eunice/.local/bin:/usr/local/bin:/usr/bin:/bin:/snap/bin
Environment=SELECTOR_GCLOUD_CONFIG=default
ExecStart=/usr/bin/python3 ${REPO_DIR}/scripts/reth_exporter.py sync-parquet --parquet-store ${PARQUET_STORE} --reth-rpc ${RETH_RPC} --through-head-offset ${HEAD_OFFSET}
StandardOutput=append:/var/log/mev-parquet-daily-sync.log
StandardError=append:/var/log/mev-parquet-daily-sync.log
EOF
}

need_sudo() {
  local target_dir
  target_dir="$(dirname "$UNIT_PATH")"
  if [[ "$EUID" -eq 0 ]]; then
    return 1
  fi
  if [[ -w "$target_dir" ]] && { [[ ! -e "$UNIT_PATH" ]] || [[ -w "$UNIT_PATH" ]]; }; then
    return 1
  fi
  return 0
}

run_priv() {
  if need_sudo; then
    sudo "$@"
  else
    "$@"
  fi
}

case "$MODE" in
  dry-run)
    tmp_unit="$(mktemp)"
    trap 'rm -f "$tmp_unit"' EXIT
    render_unit > "$tmp_unit"
    echo "=== Proposed unit (${UNIT_PATH}) ==="
    cat "$tmp_unit"
    echo ""
    if [[ -f "$UNIT_PATH" ]]; then
      echo "=== Unified diff vs existing ${UNIT_PATH} ==="
      diff -u "$UNIT_PATH" "$tmp_unit" || true
    else
      echo "=== Note: ${UNIT_PATH} does not currently exist ==="
    fi
    echo ""
    echo "[dry-run] No files or systemd units were modified."
    ;;

  apply)
    EXPORTER_PATH="${REPO_DIR}/scripts/reth_exporter.py"
    if [[ ! -f "$EXPORTER_PATH" ]]; then
      echo "Error: exporter not found at ${EXPORTER_PATH}; refuse to install broken unit." >&2
      exit 1
    fi
    /usr/bin/python3 -m py_compile "$EXPORTER_PATH"

    if [[ -f "$UNIT_PATH" ]]; then
      if [[ ! -f "$BACKUP_PATH" ]]; then
        echo "Backing up existing unit ${UNIT_PATH} -> ${BACKUP_PATH}"
        run_priv cp -a "$UNIT_PATH" "$BACKUP_PATH"
      else
        echo "Backup already exists at ${BACKUP_PATH} (preserving original backup)"
      fi
    fi

    tmp_unit="$(mktemp)"
    trap 'rm -f "$tmp_unit"' EXIT
    render_unit > "$tmp_unit"
    run_priv install -m 0644 "$tmp_unit" "$UNIT_PATH"

    if [[ "$NO_SYSTEMCTL" != "1" ]]; then
      if ! run_priv systemctl daemon-reload; then
        echo "systemctl daemon-reload failed -> rolling back" >&2
        if [[ -f "$BACKUP_PATH" ]]; then
          run_priv cp -a "$BACKUP_PATH" "$UNIT_PATH"
          run_priv systemctl daemon-reload || true
        fi
        exit 1
      fi
      if command -v systemd-analyze >/dev/null 2>&1; then
        if ! systemd-analyze verify "$UNIT_PATH" 2>&1; then
          echo "systemd-analyze verify failed -> rolling back" >&2
          if [[ -f "$BACKUP_PATH" ]]; then
            run_priv cp -a "$BACKUP_PATH" "$UNIT_PATH"
            run_priv systemctl daemon-reload || true
          fi
          exit 1
        fi
      fi
      echo "Installed and verified ${UNIT_PATH}. Run dry-run test with:"
      echo "  /usr/bin/python3 ${EXPORTER_PATH} sync-parquet --parquet-store ${PARQUET_STORE} --reth-rpc ${RETH_RPC} --dry-run"
    else
      echo "Installed ${UNIT_PATH} (systemctl skipped via --no-systemctl)."
    fi
    ;;

  rollback)
    if [[ ! -f "$BACKUP_PATH" ]]; then
      echo "Error: backup file not found at ${BACKUP_PATH}" >&2
      exit 1
    fi
    echo "Restoring ${BACKUP_PATH} -> ${UNIT_PATH}"
    run_priv cp -a "$BACKUP_PATH" "$UNIT_PATH"
    if [[ "$NO_SYSTEMCTL" != "1" ]]; then
      run_priv systemctl daemon-reload
    fi
    echo "Rollback complete."
    ;;
esac
