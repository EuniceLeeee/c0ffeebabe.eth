#!/usr/bin/env bash
# Stage 7A: 10-Second Real-Tool CI Contract Gate (Wave R0-B -> R5 mandatory exit gate).
#
# Enforces:
#  1. Static architecture gates:
#     - ZERO `napi` / `napi-derive` / `napi-build` anywhere in `crates/*` or `cargo tree`
#     - ZERO `openssl` in `cargo tree`; `mimalloc` + `rustls` (`ring`) active
#     - UNCONDITIONAL `#[global_allocator] static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;`
#     - ZERO `on_compile_cold_routes` transitional callbacks in `crates/*`
#     - ZERO raw `SystemTime::now()` inside `crates/mev-{core,graph-enum,selector-vm,botvm}/src`
#       (outside `#[cfg(test)]`)
#  2. Full workspace pure-Rust unit & concurrency tests (`cargo test --workspace`, >= 167 tests):
#     - ABBA deadlock stress (`concurrent_r2_enum_and_probe_registration_never_deadlocks`)
#     - Dual-stream continuous flood no-Rayon-pinning (`r20_dual_stream_continuous_flood_never_pins_rayon_tail_latency`)
#     - Stale-tip classification (`r23_stale_tip_classified_as_preempted_never_r2_infra_error`)
#     - R-29 `HotPoolTier` & MDBX RO thread-slot discipline guards
#     - `rusqlite` `index.sqlite` schema & Stage 6.5.4 ordered shutdown
#     - `alloy-dyn-abi` + `alloy-json-abi` smoke test
#  3. Zero-warning lint gate (`cargo clippy --workspace --all-targets -- -D warnings`)
#  4. `mev-searcher` 3-entrypoint CLI smoke (`--help`, `live --help`, `replay --help`, `accept --help`)
#  5. Offline 5-frame real-tool contract harness feeding `mev-searcher replay --stage7a-smoke`
#     directly into the host's real `latency.py` and real `C08` (`abc-journal.ts`, `abc-live.ts`,
#     `abc-perf.ts`) validators without modifying them or `listener/**`.

set -euo pipefail

export PATH="$HOME/.cargo/bin:$PATH"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$REPO_ROOT"

WAVE_ABC_TESTS_DIR="${WAVE_ABC_TESTS_DIR:-/home/eunice/Documents/Codex/2026-12-23/edited-unified-replay-and-selector-json/outputs/wave-abc-v25.1-tests/tests}"
LATENCY_PY="$WAVE_ABC_TESTS_DIR/latency.py"

if [[ ! -f "$LATENCY_PY" ]]; then
  echo "FAIL: real latency.py not found at $LATENCY_PY" >&2
  exit 1
fi

TMP_ROOT="$(mktemp -d "/tmp/stage7a-ci.XXXXXXXX")"
trap 'rm -rf -- "$TMP_ROOT"' EXIT

echo "=== [1/5] Static Pure-Rust Architecture & Boundary Gates ==="

# 1a. ZERO napi deps in crates/*/Cargo.toml or napi code/attributes/imports in crates/**/*.rs
if grep -rnE '(^|[^a-zA-Z0-9_-])napi(-derive|-build)?\b' crates/*/Cargo.toml; then
  echo "FAIL: forbidden napi dependency found in crates/*/Cargo.toml" >&2
  exit 1
fi
if grep -rnE '^\s*(use\s+napi|#\[napi|#\[cfg.*feature\s*=\s*"napi"|extern\s+crate\s+napi)|\bnapi::|\bnapi_derive::' crates/ --include='*.rs'; then
  echo "FAIL: forbidden napi binding/cfg found in crates/**/*.rs" >&2
  exit 1
fi

# 1b. ZERO napi or openssl in workspace dependency tree; mimalloc + rustls(ring) required
TREE_FILE="$TMP_ROOT/cargo-tree.txt"
cargo tree --workspace > "$TREE_FILE"
if grep -qE '\bnapi(-derive|-build)?\b' "$TREE_FILE"; then
  echo "FAIL: napi present in cargo tree --workspace" >&2
  exit 1
fi
if grep -qE '\bopenssl(-sys)?\b' "$TREE_FILE"; then
  echo "FAIL: openssl present in cargo tree --workspace (must use rustls + ring)" >&2
  exit 1
fi
if ! grep -q '\bmimalloc v' "$TREE_FILE"; then
  echo "FAIL: mimalloc missing from cargo tree --workspace" >&2
  exit 1
fi
if ! grep -q '\brustls v' "$TREE_FILE"; then
  echo "FAIL: rustls missing from cargo tree --workspace" >&2
  exit 1
fi
if ! grep -q '\bring v' "$TREE_FILE"; then
  echo "FAIL: ring crypto provider missing from cargo tree --workspace" >&2
  exit 1
fi

# 1c. UNCONDITIONAL mimalloc global allocator in crates/mev-bin/src/main.rs
python3 - <<'PY'
with open("crates/mev-bin/src/main.rs", "r", encoding="utf-8") as f:
    lines = f.readlines()
found = False
for i, line in enumerate(lines):
    if line.strip() == "#[global_allocator]":
        prev = lines[i - 1].strip() if i > 0 else ""
        nxt = lines[i + 1].strip() if i + 1 < len(lines) else ""
        if prev.startswith("#[cfg"):
            raise SystemExit("FAIL: #[global_allocator] in mev-bin is gated behind #[cfg]!")
        if "mimalloc::MiMalloc" not in nxt:
            raise SystemExit(f"FAIL: unexpected global_allocator line: {nxt}")
        found = True
        break
if not found:
    raise SystemExit("FAIL: missing unconditional #[global_allocator] mimalloc::MiMalloc in mev-bin")
print("PASS: unconditional mimalloc global allocator verified")
PY

# 1d. ZERO transitional on_compile_cold_routes in crates/
if grep -rn "on_compile_cold_routes" crates/; then
  echo "FAIL: transitional on_compile_cold_routes still present in crates/" >&2
  exit 1
fi

# 1e. ZERO raw SystemTime::now() in core crates outside #[cfg(test)]
python3 - <<'PY'
import glob

violations = []
for crate in ("mev-core", "mev-graph-enum", "mev-selector-vm", "mev-botvm"):
    for path in sorted(glob.glob(f"crates/{crate}/src/**/*.rs", recursive=True)):
        with open(path, "r", encoding="utf-8") as f:
            lines = f.readlines()
        in_test = False
        for lineno, line in enumerate(lines, 1):
            stripped = line.strip()
            if stripped.startswith("#[cfg(test)]"):
                in_test = True
            if not in_test and "SystemTime::now" in line and not stripped.startswith("//"):
                violations.append(f"{path}:{lineno}: {stripped}")
if violations:
    raise SystemExit("FAIL: raw SystemTime::now() found in core crates:\n" + "\n".join(violations))
print("PASS: zero raw SystemTime::now() in mev-{core,graph-enum,selector-vm,botvm}/src")
PY

echo "=== [2/5] Cargo Test --workspace (167+ pure-Rust & concurrency tests) ==="
TEST_LOG="$TMP_ROOT/cargo-test.log"
cargo test --workspace 2>&1 | tee "$TEST_LOG"

TOTAL_PASSED="$(awk '/test result: ok\./ { sum += $4 } END { print sum + 0 }' "$TEST_LOG")"
echo "Workspace total unit tests passed: $TOTAL_PASSED"
if (( TOTAL_PASSED < 167 )); then
  echo "FAIL: expected >= 167 passing workspace tests, got $TOTAL_PASSED" >&2
  exit 1
fi

for required_test in \
  "concurrent_r2_enum_and_probe_registration_never_deadlocks" \
  "r20_dual_stream_continuous_flood_never_pins_rayon_tail_latency" \
  "r23_stale_tip_classified_as_preempted_never_r2_infra_error" \
  "r29_hot_pool_tier_bounds_best_effort_mempool_and_never_starves_high_priority" \
  "r29_mdbx_ro_thread_slot_discipline_blocks_tokio_journal_sqlite_and_allows_hot_bulk_pools" \
  "rusqlite_flight_recorder_schema_roundtrip_and_ordered_shutdown" \
  "alloy_dyn_abi_and_json_abi_smoke_encode_and_decode"
do
  if ! grep -q "test .*${required_test} ... ok" "$TEST_LOG"; then
    echo "FAIL: required Stage 7A / R0-B test did not run or pass: $required_test" >&2
    exit 1
  fi
done
echo "PASS: all required concurrency/deadlock/no-pinning/stale_tip/R-29/rusqlite/dyn-abi tests passed"

echo "=== [3/5] Cargo Clippy (--workspace --all-targets -- -D warnings) ==="
cargo clippy --workspace --all-targets -- -D warnings

echo "=== [4/5] Single-Binary mev-searcher 3-Entrypoint CLI Smoke ==="
cargo build -p mev-bin --bin mev-searcher
BIN="$REPO_ROOT/target/debug/mev-searcher"
"$BIN" --help >/dev/null
"$BIN" live --help >/dev/null
"$BIN" replay --help >/dev/null
"$BIN" accept --help >/dev/null
echo "PASS: mev-searcher --help, live --help, replay --help, accept --help all clean"

echo "=== [5/5] Offline 5-Frame Real-Tool Contract Harness (Real latency.py + Real C08) ==="
SMOKE_DIR="$TMP_ROOT/smoke-run"
mkdir -p "$SMOKE_DIR"
"$BIN" replay --stage7a-smoke --run-dir "$SMOKE_DIR"

# 5a. Feed live.log directly into host's REAL latency.py
LATENCY_JSON="$TMP_ROOT/latency.json"
python3 -B "$LATENCY_PY" "$SMOKE_DIR/live.log" > "$LATENCY_JSON"
cat "$LATENCY_JSON"
python3 - "$LATENCY_JSON" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    res = json.load(f)
assert res["candidate100ms"] == "PASS", f"latency.py candidate100ms != PASS: {res}"
stats = res["stats"]
for bad in ("unclassified", "bad_record", "missing_r2cap", "r2_capped", "aborted", "pre_candidate_abort"):
    assert stats.get(bad, 0) == 0, f"latency.py {bad} != 0: {stats}"
assert stats.get("candidates", 0) == 5, f"expected 5 candidates: {stats}"
assert stats.get("profitable", 0) == 2, f"expected 2 profitable frames: {stats}"
print("PASS: real latency.py verdict=PASS (5 candidates, 2 profitable, 0 bad/unclassified/r2cap)")
PY

# 5b. Feed SMOKE_DIR directly into host's REAL C08 validators (abc-journal.ts, abc-live.ts, abc-perf.ts)
C08_STAGE="$TMP_ROOT/c08-stage"
mkdir -p "$C08_STAGE/listener/src/searcher/test"
ln -s "$REPO_ROOT/listener/node_modules" "$C08_STAGE/listener/node_modules"
ln -s "$REPO_ROOT/listener/package.json" "$C08_STAGE/listener/package.json"
for d in "$REPO_ROOT/listener/src/searcher"/*; do
  base="$(basename "$d")"
  if [[ "$base" != "test" ]]; then
    ln -s "$d" "$C08_STAGE/listener/src/searcher/$base"
  fi
done
cp "$WAVE_ABC_TESTS_DIR"/* "$C08_STAGE/listener/src/searcher/test/"

cat > "$C08_STAGE/listener/src/searcher/test/stage7a-verify.mts" <<'EOF'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { auditJournal, verifyIdentity, checkClose, sanitized, segments } from "./abc-journal.js";
import { blockTiming, blockBudget, matchPrinted, legacyLatency } from "./abc-live.js";
import { budget } from "./abc-perf.js";
import { openNodeSqliteDatabase } from "../backrun/victim-flight-recorder.js";

const dir = process.argv[2]!;
const baseJsonl = join(dir, "state-stream-frames.jsonl");

// 1. Real abc-journal.ts audit (verifies 0600 perms, 6+2 identity fields, sanitization, recorder_close)
const segFiles = segments(baseJsonl);
assert.equal(segFiles.length, 1);
const j = await auditJournal(baseJsonl);
verifyIdentity(j.identity);
assert.equal(j.frames.size, 5, "expected 5 recorded frames");

// Parse JSONL lifecycle samples and live.log printed lines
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
assert.equal(samples.length, 5);

// 2. Real abc-live.ts blockTiming, blockBudget, matchPrinted, legacyLatency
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
blockBudget(obs, warm, 1);
matchPrinted(samples, prints);
const lat = legacyLatency(join(dir, "live.log"));
assert.equal(lat.evidence, "PASS");

// 3. Real abc-perf.ts budget check
const perf = budget(samples, [...obs.values()]);
assert.equal(perf.frames, 5);
assert.equal(perf.candidates, 5);
assert.equal(perf.profit, 2);

// 4. Verify rusqlite flight-recorder/index.sqlite readability via Node 26 node:sqlite
const db = openNodeSqliteDatabase(join(dir, "flight-recorder", "index.sqlite"), { readOnly: true });
try {
  const countRow = db.prepare("SELECT COUNT(*) as c FROM trace_events").get() as { c: number };
  assert.equal(countRow.c, 17, "expected 5*(S0,S4,S5) + 2*S9 = 17 trace_events rows");
  const s9Row = db.prepare("SELECT COUNT(*) as c FROM trace_events WHERE stage_id = 9").get() as { c: number };
  assert.equal(s9Row.c, 2, "expected 2 S9_SIGNED trace rows");
} finally {
  db.close();
}

console.log(
  "PASS: real C08 (abc-journal + abc-live + abc-perf + index.sqlite) verified:",
  JSON.stringify({ frames: perf.frames, profit: perf.profit, p50: perf.p50, candidateMax: perf.candidateMax }),
);
EOF

(cd "$C08_STAGE/listener" && node --import tsx src/searcher/test/stage7a-verify.mts "$SMOKE_DIR")

echo "=== STAGE 7A 10-SECOND REAL-TOOL CI: ALL CHECKS PASSED ==="
