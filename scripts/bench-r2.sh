#!/usr/bin/env bash
set -euo pipefail

# Stage 1 offline benchmark builder & runner for listener/revm-sim.
# Explicitly pins the rustup toolchain (~/.cargo/bin) so edition = "2024"
# never falls back to system /usr/bin/rustc 1.75.0.

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CARGO_BIN="${CARGO_BIN:-$HOME/.cargo/bin/cargo}"
RUSTC_BIN="${RUSTC_BIN:-$HOME/.cargo/bin/rustc}"

if [[ ! -x "$CARGO_BIN" || ! -x "$RUSTC_BIN" ]]; then
  echo "ERROR: rustup toolchain not found at $CARGO_BIN / $RUSTC_BIN" >&2
  exit 1
fi

export PATH="$(dirname "$CARGO_BIN"):$PATH"
export RUSTC="$RUSTC_BIN"

RUSTC_VER="$("$RUSTC_BIN" --version)"
echo "[bench-r2] using $RUSTC_VER"

MAJOR_MINOR="$(echo "$RUSTC_VER" | awk '{print $2}' | awk -F. '{printf "%d.%d", $1, $2}')"
MAJOR="${MAJOR_MINOR%%.*}"
MINOR="${MAJOR_MINOR##*.}"
if (( MAJOR < 1 || (MAJOR == 1 && MINOR < 85) )); then
  echo "ERROR: revm-sim edition=2024 requires rustc >= 1.85, found $RUSTC_VER" >&2
  exit 1
fi

MANIFEST="$REPO_ROOT/listener/revm-sim/Cargo.toml"
"$CARGO_BIN" build --release --locked --manifest-path "$MANIFEST"

BIN="$REPO_ROOT/listener/revm-sim/target/release/revm-sim"
"$BIN" health

if [[ $# -ge 1 ]]; then
  exec "$BIN" bench-r2 "$@"
fi
