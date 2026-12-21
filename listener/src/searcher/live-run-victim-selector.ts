import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  PRODUCTION_RELEASE_ARTIFACT_SPECS,
  computeReadyTableRegistryDigest,
  getEffectiveReadyTableRegistry,
  listReleaseStagingSpecs,
  resolveAllowedRunShadowLogFiles,
  resolveReadyCompanionArtifacts,
  resolveVictimShadowLogSpecs,
  type ReleaseStagingSpec,
} from "./production-startup-package.mjs";
import {
  parseShadowSubmissionGroupsFromContents,
  type ShadowSubmissionGroup,
  type ShadowSubmissionSourceInput,
} from "./competitor-triage.js";
import {
  decodeOrderflowBufferWithStats,
  indexOrderflowWindowRecords,
  ORDERFLOW_SEGMENT_BLOCKS,
  orderflowSegmentBaseBlock,
  orderflowSegmentFileName,
  type IndexedOrderflowWindow,
  type OrderflowJournalRecord,
  type OrderflowWindowIntegrityInput,
} from "./orderflow/observed-orderflow-journal.js";
import {
  parseStateStreamShadowJsonl,
  type StateStreamShadowClue,
} from "./orderflow/orderflow-evidence.js";
import {
  DEFAULT_STATE_STREAM_FRAMES_READ_MAX_BYTES,
  parseRecordedLiveStateStreamFramesJsonl,
  type HistoricalStateStreamReplayBundle,
  type ParsedRecordedLiveStateStreamFrames,
} from "./backrun/state-stream-historical-replay.js";

export type { HistoricalStateStreamReplayBundle, StateStreamShadowClue };

export const DEFAULT_MANUAL_LIVE_RUNS_ROOT = "/opt/mev-cloud/manual-live/runs";
export const DEFAULT_MANUAL_LIVE_ORDERFLOW_JOURNAL_DIR = "/opt/mev-cloud/manual-live/orderflow-journal";

export function getLiveRunVictimShadowSpecs(): ReadonlyArray<{
  readonly file: string;
  readonly channel: string;
}> {
  return resolveVictimShadowLogSpecs();
}

export const LIVE_RUN_VICTIM_SHADOW_SPECS: ReadonlyArray<{
  readonly file: string;
  readonly channel: string;
}> = getLiveRunVictimShadowSpecs();

export const LIVE_RUN_READY_ALLOWLIST: readonly string[] = Object.freeze(
  listReleaseStagingSpecs().map((spec) => spec.stagedName),
);

const STAGED_READY_MANIFEST_FILE = ".staged-manifest-v2.json";

export type LiveRunVictimMode = "bundled" | "seen";

export interface LiveRunCatalogEntry {
  readonly runId: string;
  readonly runDir: string;
  readonly permitStatus: string | null;
  readonly permitMode: string | null;
  readonly strategy: string | null;
  readonly startedAtMs: number | null;
  readonly endedAtMs: number | null;
  readonly windowActivated: boolean;
  readonly windowFromBlock: number | null;
  readonly windowToBlock: number | null;
  readonly observedMinBlock: number | null;
  readonly observedMaxBlock: number | null;
  readonly shadowFilesPresent: readonly string[];
  readonly releaseDir?: string | null;
  readonly runtimeInputDir?: string | null;
  readonly runtimeInputEdgeSha256?: string | null;
}

export interface StagedLiveRunReadyInput {
  readonly readyDir: string;
  readonly inputPath: string;
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly edgeRows: number;
  readonly edgeSha256: string;
  readonly releaseDir: string;
  readonly acceptanceDir: string | null;
  readonly receiptPath: string | null;
  readonly edgeTouchBindingsPath: string | null;
  readonly touchBindingsExpectedButMissing: boolean;
  readonly reusedCache: boolean;
  readonly usedSudoReader: boolean;
}

export interface ResolvedLiveRunInfo extends LiveRunCatalogEntry {
  readonly selector: "latest" | "active" | "explicit";
  readonly usedSudoReader: boolean;
}

export const LIVE_RUN_STATE_STREAM_SHADOW_FILE = "state-stream-shadow.jsonl";
export const LIVE_RUN_STATE_STREAM_FRAMES_FILE = "state-stream-frames.jsonl";

export interface LoadedLiveRunStateStreamFrames {
  readonly available: boolean;
  readonly sourceRunId: string | null;
  readonly sourcePath: string | null;
  readonly truncated: boolean;
  readonly bundles: readonly HistoricalStateStreamReplayBundle[];
  readonly bundlesByBlock: ReadonlyMap<number, readonly HistoricalStateStreamReplayBundle[]>;
  readonly stats: ParsedRecordedLiveStateStreamFrames["stats"];
}

export interface LoadedLiveRunVictims {
  readonly runInfo: ResolvedLiveRunInfo;
  readonly victimMode: LiveRunVictimMode;
  readonly groups: readonly ShadowSubmissionGroup[];
  readonly effectiveFromBlock: number | null;
  readonly effectiveToBlock: number | null;
  readonly stats: {
    readonly shadowFilesRead: readonly string[];
    readonly bundledVictims: number;
    readonly seenAdmittedVictimsInWindow: number;
    readonly seenFilteredDropVictimsInWindow: number;
    readonly seenOnlyVictims: number;
    readonly totalVictims: number;
    readonly seenStateStreamAddressesInWindow?: number;
    readonly journalGapMarkersInWindow?: number;
  };
}

interface SafePermitMeta {
  readonly status: string | null;
  readonly mode: string | null;
  readonly firstTargetBlock: number | null;
  readonly lastTargetBlock: number | null;
  readonly startedAtMs: number | null;
  readonly validUntilMs: number | null;
}

function isReadableDirectly(path: string): boolean {
  try {
    accessSync(path, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function parseFiniteInt(v: unknown): number | null {
  if (typeof v === "number" && Number.isSafeInteger(v)) return v;
  if (typeof v === "string" && /^\d+$/.test(v.trim())) {
    const n = Number(v.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

function parsePositiveTimestampMs(v: unknown): number | null {
  const n = parseFiniteInt(v);
  if (n !== null && n > 0) return n;
  if (typeof v === "string" && Number.isFinite(Date.parse(v))) {
    const parsed = Date.parse(v);
    return parsed > 0 ? parsed : null;
  }
  return null;
}

function extractSafePermitMeta(obj: Record<string, unknown> | null): SafePermitMeta {
  if (!obj) {
    return {
      status: null,
      mode: null,
      firstTargetBlock: null,
      lastTargetBlock: null,
      startedAtMs: null,
      validUntilMs: null,
    };
  }
  return {
    status: typeof obj.status === "string" ? obj.status : null,
    mode: typeof obj.mode === "string" ? obj.mode : null,
    firstTargetBlock: parseFiniteInt(obj.firstTargetBlock),
    lastTargetBlock: parseFiniteInt(obj.lastTargetBlock),
    startedAtMs: parsePositiveTimestampMs(obj.startedAtMs),
    validUntilMs: parsePositiveTimestampMs(obj.validUntilMs),
  };
}

function parseObservedBlockBoundsFromEvents(eventsRaw: string): { minBlock: number | null; maxBlock: number | null; maxTsMs: number | null } {
  let minBlock: number | null = null;
  let maxBlock: number | null = null;
  let maxTsMs: number | null = null;
  for (const line of eventsRaw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const o = JSON.parse(t) as Record<string, unknown>;
      const blk = parseFiniteInt(
        o.blockNumber ?? o.block_number ?? o.sourceBlock ?? o.source_block ?? o.state_block ?? o.head,
      );
      if (blk !== null && blk > 0) {
        if (minBlock === null || blk < minBlock) minBlock = blk;
        if (maxBlock === null || blk > maxBlock) maxBlock = blk;
      }
      const ts = parsePositiveTimestampMs(
        o.observedAtMs ?? o.observed_at_ms ?? o.source_head_seen_at_ms ?? o.tsMs ?? o.ts_ms ?? o.ts,
      );
      if (ts !== null && (maxTsMs === null || ts > maxTsMs)) maxTsMs = ts;
    } catch {
      // ignore malformed event line
    }
  }
  return { minBlock, maxBlock, maxTsMs };
}

function inspectRunDirDirectly(runDir: string): LiveRunCatalogEntry | null {
  try {
    if (!existsSync(runDir) || !statSync(runDir).isDirectory()) return null;
  } catch {
    return null;
  }
  const readJsonSafe = (name: string): Record<string, unknown> | null => {
    const p = join(runDir, name);
    if (!existsSync(p)) return null;
    try {
      const parsed = JSON.parse(readFileSync(p, "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };
  const permit = extractSafePermitMeta(readJsonSafe("permit.json"));
  const win = readJsonSafe("window.json");
  const req = readJsonSafe("request.json");
  const shadowFilesPresent = getLiveRunVictimShadowSpecs()
    .map((s) => s.file)
    .filter((f) => existsSync(join(runDir, f)));
  const eventsPath = join(runDir, "events.jsonl");
  const evBounds = existsSync(eventsPath)
    ? parseObservedBlockBoundsFromEvents(readFileSync(eventsPath, "utf8"))
    : { minBlock: null, maxBlock: null, maxTsMs: null };

  const winFrom = parseFiniteInt(win?.from) ?? (permit.firstTargetBlock !== null && permit.firstTargetBlock > 1 ? permit.firstTargetBlock - 1 : null);
  const winTo = parseFiniteInt(win?.to) ?? (permit.lastTargetBlock !== null && permit.lastTargetBlock > 500 ? permit.lastTargetBlock - 1 : null);
  const strategy = typeof req?.strategy === "string" ? req.strategy : permit.mode;

  let releaseDir: string | null = null;
  let runtimeInputDir: string | null = null;
  let runtimeInputEdgeSha256: string | null = null;
  const profilePath = typeof req?.profilePath === "string" ? req.profilePath.trim() : "";
  if (profilePath && basename(profilePath) === "profile.json") {
    const rel = dirname(profilePath);
    const ri = join(rel, "runtime-input");
    const inp = join(ri, "sql-live-input.json");
    if (existsSync(inp)) {
      releaseDir = rel;
      runtimeInputDir = ri;
      try {
        const parsedInp = JSON.parse(readFileSync(inp, "utf8")) as { swaps?: { edgeSha256?: unknown } };
        if (typeof parsedInp?.swaps?.edgeSha256 === "string" && /^[0-9a-f]{64}$/i.test(parsedInp.swaps.edgeSha256)) {
          runtimeInputEdgeSha256 = parsedInp.swaps.edgeSha256.toLowerCase();
        }
      } catch {
        // ignore malformed sql-live-input.json
      }
    }
  }

  return Object.freeze({
    runId: basename(runDir),
    runDir,
    permitStatus: permit.status,
    permitMode: permit.mode,
    strategy,
    startedAtMs: permit.startedAtMs,
    endedAtMs: evBounds.maxTsMs ?? permit.validUntilMs,
    windowActivated: Boolean(win?.activated === true),
    windowFromBlock: winFrom,
    windowToBlock: winTo,
    observedMinBlock: evBounds.minBlock,
    observedMaxBlock: evBounds.maxBlock,
    shadowFilesPresent: Object.freeze(shadowFilesPresent),
    releaseDir,
    runtimeInputDir,
    runtimeInputEdgeSha256,
  });
}

function runScopedSudoPythonJson<T>(script: string, args: readonly string[]): T {
  const out = execFileSync("sudo", ["-n", "python3", "-c", script, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(out) as T;
}

const SUDO_CATALOG_SCRIPT = `
import datetime, json, os, sys
root = sys.argv[1]
shadow_names = json.loads(sys.argv[2]) if len(sys.argv) > 2 else []
single_dir = sys.argv[3] if len(sys.argv) > 3 else ""

def parse_int(v):
    if isinstance(v, bool): return None
    if isinstance(v, int): return v
    if isinstance(v, str) and v.strip().isdigit(): return int(v.strip())
    return None

def parse_pos_ts(v):
    n = parse_int(v)
    if n is not None and n > 0: return n
    if isinstance(v, str) and v:
        try:
            dt = datetime.datetime.fromisoformat(v.replace("Z", "+00:00"))
            ms = int(dt.timestamp() * 1000)
            return ms if ms > 0 else None
        except Exception:
            return None
    return None

def parse_ts_ms(o):
    for k in ("observedAtMs", "observed_at_ms", "source_head_seen_at_ms", "tsMs", "ts_ms", "ts"):
        t = parse_pos_ts(o.get(k))
        if t is not None: return t
    return None

def inspect_one(d):
    if not os.path.isdir(d): return None
    def rj(name):
        p = os.path.join(d, name)
        if not os.path.isfile(p): return None
        try:
            x = json.load(open(p))
            return x if isinstance(x, dict) else None
        except Exception:
            return None
    perm = rj("permit.json") or {}
    win = rj("window.json") or {}
    req = rj("request.json") or {}
    shadows = [f for f in shadow_names if os.path.isfile(os.path.join(d, f))]
    min_b = max_b = max_ts = None
    ev_p = os.path.join(d, "events.jsonl")
    if os.path.isfile(ev_p):
        try:
            for line in open(ev_p, errors="replace"):
                line = line.strip()
                if not line: continue
                try: o = json.loads(line)
                except Exception: continue
                b = parse_int(o.get("blockNumber") or o.get("block_number") or o.get("sourceBlock") or o.get("source_block") or o.get("state_block") or o.get("head"))
                if b and b > 0:
                    if min_b is None or b < min_b: min_b = b
                    if max_b is None or b > max_b: max_b = b
                ts = parse_ts_ms(o)
                if ts is not None and (max_ts is None or ts > max_ts):
                    max_ts = ts
        except Exception:
            pass
    first_t = parse_int(perm.get("firstTargetBlock"))
    last_t = parse_int(perm.get("lastTargetBlock"))
    wf = parse_int(win.get("from"))
    if wf is None and first_t is not None and first_t > 1: wf = first_t - 1
    wt = parse_int(win.get("to"))
    if wt is None and last_t is not None and last_t > 500: wt = last_t - 1
    rel_dir = ri_dir = edge_sha = None
    prof_p = req.get("profilePath")
    if isinstance(prof_p, str) and os.path.basename(prof_p) == "profile.json":
        cand_rel = os.path.dirname(prof_p)
        cand_ri = os.path.join(cand_rel, "runtime-input")
        cand_inp = os.path.join(cand_ri, "sql-live-input.json")
        if os.path.isfile(cand_inp):
            rel_dir = cand_rel
            ri_dir = cand_ri
            try:
                inp_obj = json.load(open(cand_inp))
                es = (inp_obj.get("swaps") or {}).get("edgeSha256")
                if isinstance(es, str) and len(es) == 64:
                    edge_sha = es.lower()
            except Exception:
                pass
    return {
        "runId": os.path.basename(d),
        "runDir": d,
        "permitStatus": perm.get("status") if isinstance(perm.get("status"), str) else None,
        "permitMode": perm.get("mode") if isinstance(perm.get("mode"), str) else None,
        "strategy": req.get("strategy") if isinstance(req.get("strategy"), str) else (perm.get("mode") if isinstance(perm.get("mode"), str) else None),
        "startedAtMs": parse_pos_ts(perm.get("startedAtMs")),
        "endedAtMs": max_ts if max_ts is not None else parse_pos_ts(perm.get("validUntilMs")),
        "windowActivated": bool(win.get("activated") is True),
        "windowFromBlock": wf,
        "windowToBlock": wt,
        "observedMinBlock": min_b,
        "observedMaxBlock": max_b,
        "shadowFilesPresent": shadows,
        "releaseDir": rel_dir,
        "runtimeInputDir": ri_dir,
        "runtimeInputEdgeSha256": edge_sha,
    }

if single_dir:
    entry = inspect_one(single_dir)
    print(json.dumps([entry] if entry else []))
else:
    if not os.path.isdir(root):
        print("[]")
    else:
        names = sorted((n for n in os.listdir(root) if n.startswith("live-")), reverse=True)
        out = []
        for n in names:
            e = inspect_one(os.path.join(root, n))
            if e: out.append(e)
        print(json.dumps(out))
`;

const SUDO_READ_SHADOWS_SCRIPT = `
import json, os, sys
run_dir = os.path.realpath(sys.argv[1])
allowed = set(json.loads(sys.argv[2])) if len(sys.argv) > 2 else set()
out = {}
for name in sys.argv[3:]:
    if name not in allowed or "/" in name or "\\\\" in name or ".." in name: continue
    p = os.path.join(run_dir, name)
    if not os.path.isfile(p) or os.path.islink(p): continue
    real_p = os.path.realpath(p)
    if not real_p.startswith(run_dir + os.sep): continue
    out[name] = open(real_p, "r", encoding="utf-8", errors="replace").read()
print(json.dumps(out))
`;

const SUDO_READ_STATE_STREAM_FRAMES_SCRIPT = `
import json, os, sys
run_dir = os.path.realpath(sys.argv[1])
name = sys.argv[2]
max_bytes = int(sys.argv[3])
target_blocks = set(json.loads(sys.argv[4])) if len(sys.argv) > 4 and sys.argv[4] else None
if name != "state-stream-frames.jsonl" or "/" in name or "\\\\" in name or ".." in name:
    print(json.dumps({"available": False, "content": "", "truncated": False}))
    sys.exit(0)
p = os.path.join(run_dir, name)
if not os.path.isfile(p) or os.path.islink(p):
    print(json.dumps({"available": False, "content": "", "truncated": False}))
    sys.exit(0)
real_p = os.path.realpath(p)
if not real_p.startswith(run_dir + os.sep):
    print(json.dumps({"available": False, "content": "", "truncated": False}))
    sys.exit(0)
lines = []
read_bytes = 0
truncated = False
with open(real_p, "rb") as fh:
    for raw_line in fh:
        if read_bytes + len(raw_line) > max_bytes:
            truncated = True
            break
        read_bytes += len(raw_line)
        text = raw_line.decode("utf-8", errors="replace").strip()
        if not text:
            continue
        if target_blocks is not None:
            try:
                obj = json.loads(text)
            except Exception:
                continue
            if not isinstance(obj, dict):
                continue
            if obj.get("type") == "policy":
                lines.append(text)
                continue
            fr = obj.get("frame") if isinstance(obj.get("frame"), dict) else obj
            tb = fr.get("targetBlock") if isinstance(fr, dict) else None
            if tb in target_blocks:
                lines.append(text)
        else:
            lines.append(text)
print(json.dumps({"available": True, "content": "\\n".join(lines), "truncated": truncated}))
`;

const SUDO_READ_SEGMENTS_SCRIPT = `
import base64, json, os, re, sys
jdir = sys.argv[1]
seg_names = sys.argv[2:]
out = {}
for name in seg_names:
    if not re.match(r"^segment-\\d+\\.bin$", name): continue
    p = os.path.join(jdir, name)
    if os.path.isfile(p):
        out[name] = base64.b64encode(open(p, "rb").read()).decode("ascii")
print(json.dumps(out))
`;

const SUDO_STREAM_READY_SCRIPT = `
import json, os, struct, sys
release_dir = os.path.normpath(sys.argv[1])
specs = json.loads(sys.argv[2])
ri_dir = os.path.join(release_dir, "runtime-input")
if not os.path.isdir(ri_dir):
    sys.exit(2)
out = sys.stdout.buffer
for spec in specs:
    name = spec.get("stagedName", "")
    rel = spec.get("releaseRelPath", "")
    if not name or not rel or "/" in name or "\\\\" in name or name.startswith("."):
        continue
    if os.path.isabs(rel) or ".." in rel.split("/"):
        continue
    p = os.path.join(release_dir, rel)
    if not os.path.isfile(p):
        p = os.path.join(ri_dir, name)
    if not os.path.isfile(p):
        continue
    real_p = os.path.realpath(p)
    real_root = os.path.realpath(release_dir)
    if real_p != real_root and not real_p.startswith(real_root + os.sep):
        continue
    data = open(real_p, "rb").read()
    nb = name.encode("utf-8")
    out.write(struct.pack(">IQ", len(nb), len(data)))
    out.write(nb)
    out.write(data)
out.flush()
`;

function listLiveRunCatalog(runsRoot: string): { entries: readonly LiveRunCatalogEntry[]; usedSudoReader: boolean } {
  if (isReadableDirectly(runsRoot)) {
    const names = readdirSync(runsRoot)
      .filter((n) => n.startsWith("live-"))
      .sort((a, b) => b.localeCompare(a));
    const entries: LiveRunCatalogEntry[] = [];
    for (const name of names) {
      const e = inspectRunDirDirectly(join(runsRoot, name));
      if (e) entries.push(e);
    }
    return { entries, usedSudoReader: false };
  }
  const shadowNamesJson = JSON.stringify(getLiveRunVictimShadowSpecs().map((s) => s.file));
  const entries = runScopedSudoPythonJson<LiveRunCatalogEntry[]>(SUDO_CATALOG_SCRIPT, [
    runsRoot,
    shadowNamesJson,
  ]);
  return { entries, usedSudoReader: true };
}

function inspectSingleLiveRun(runDir: string): { entry: LiveRunCatalogEntry | null; usedSudoReader: boolean } {
  if (isReadableDirectly(runDir)) {
    return { entry: inspectRunDirDirectly(runDir), usedSudoReader: false };
  }
  const shadowNamesJson = JSON.stringify(getLiveRunVictimShadowSpecs().map((s) => s.file));
  const list = runScopedSudoPythonJson<LiveRunCatalogEntry[]>(SUDO_CATALOG_SCRIPT, [
    runDir,
    shadowNamesJson,
    runDir,
  ]);
  return { entry: list[0] ?? null, usedSudoReader: true };
}

export function pickLatestEndedLiveRun(entries: readonly LiveRunCatalogEntry[]): LiveRunCatalogEntry | null {
  const ended = entries.filter((e) => e.permitStatus === "stopped" || e.permitStatus === "completed");
  if (ended.length === 0) return null;
  // Prefer newest ended run that actually entered an active window or emitted victim shadows,
  // avoiding aborted warmup-only directories when a real ended run exists.
  const meaningful = ended.find((e) => e.windowActivated || e.shadowFilesPresent.length > 0);
  return meaningful ?? ended[0]!;
}

export function pickActiveLiveRun(entries: readonly LiveRunCatalogEntry[]): LiveRunCatalogEntry | null {
  const active = entries.filter((e) => e.permitStatus === "active" || e.permitStatus === "pending");
  return active[0] ?? null;
}

export function resolveLiveRunSelection(input: {
  readonly spec: string;
  readonly runsRoot?: string;
}): ResolvedLiveRunInfo {
  const runsRoot = resolve(input.runsRoot ?? DEFAULT_MANUAL_LIVE_RUNS_ROOT);
  const spec = input.spec.trim();
  assert(spec.length > 0, "--live-run value cannot be empty");

  if (spec === "latest") {
    const { entries, usedSudoReader } = listLiveRunCatalog(runsRoot);
    const picked = pickLatestEndedLiveRun(entries);
    assert(
      picked !== null,
      `No ended live run (permit status stopped/completed) found under ${runsRoot}`,
    );
    return Object.freeze({ ...picked, selector: "latest" as const, usedSudoReader });
  }

  if (spec === "active") {
    const { entries, usedSudoReader } = listLiveRunCatalog(runsRoot);
    const picked = pickActiveLiveRun(entries);
    assert(
      picked !== null,
      `No active live run (permit status active/pending) found under ${runsRoot}`,
    );
    return Object.freeze({ ...picked, selector: "active" as const, usedSudoReader });
  }

  const candidateDir =
    spec.includes("/") || spec.startsWith(".") ? resolve(spec) : resolve(runsRoot, spec);
  const { entry, usedSudoReader } = inspectSingleLiveRun(candidateDir);
  assert(entry !== null, `Live run directory not found or unreadable: ${candidateDir}`);
  return Object.freeze({ ...entry, selector: "explicit" as const, usedSudoReader });
}

function readShadowFilesForRun(
  runInfo: ResolvedLiveRunInfo,
): ReadonlyArray<{ readonly file: string; readonly channel: string; readonly content: string }> {
  const presentSpecs = getLiveRunVictimShadowSpecs().filter((s) =>
    runInfo.shadowFilesPresent.includes(s.file),
  );
  if (presentSpecs.length === 0) return [];

  if (!runInfo.usedSudoReader && isReadableDirectly(runInfo.runDir)) {
    return presentSpecs
      .filter((s) => existsSync(join(runInfo.runDir, s.file)))
      .map((s) => ({
        file: s.file,
        channel: s.channel,
        content: readFileSync(join(runInfo.runDir, s.file), "utf8"),
      }));
  }

  const rawMap = runScopedSudoPythonJson<Record<string, string>>(SUDO_READ_SHADOWS_SCRIPT, [
    runInfo.runDir,
    JSON.stringify(resolveAllowedRunShadowLogFiles()),
    ...presentSpecs.map((s) => s.file),
  ]);
  return presentSpecs
    .filter((s) => typeof rawMap[s.file] === "string")
    .map((s) => ({
      file: s.file,
      channel: s.channel,
      content: rawMap[s.file]!,
    }));
}

/**
 * Read structured `state-stream-shadow.jsonl` submission clues for a live run WITHOUT
 * ever mixing non-txHash snapshot signal IDs into `LIVE_RUN_VICTIM_SHADOW_SPECS` or
 * on-chain `eth_getTransactionReceipt` victim lookups.
 */
export function readStateStreamShadowCluesForRun(
  runInfo: ResolvedLiveRunInfo,
): readonly StateStreamShadowClue[] {
  let raw = "";
  const fullPath = join(runInfo.runDir, LIVE_RUN_STATE_STREAM_SHADOW_FILE);
  if (!runInfo.usedSudoReader && isReadableDirectly(runInfo.runDir)) {
    if (!existsSync(fullPath)) return [];
    raw = readFileSync(fullPath, "utf8");
  } else {
    const rawMap = runScopedSudoPythonJson<Record<string, string>>(SUDO_READ_SHADOWS_SCRIPT, [
      runInfo.runDir,
      JSON.stringify(resolveAllowedRunShadowLogFiles()),
      LIVE_RUN_STATE_STREAM_SHADOW_FILE,
    ]);
    raw = rawMap[LIVE_RUN_STATE_STREAM_SHADOW_FILE] ?? "";
  }
  if (!raw.trim()) return [];
  return parseStateStreamShadowJsonl(raw).clues;
}

function emptyLoadedStateStreamFrames(
  sourceRunId: string | null = null,
  sourcePath: string | null = null,
): LoadedLiveRunStateStreamFrames {
  return Object.freeze({
    available: false,
    sourceRunId,
    sourcePath,
    truncated: false,
    bundles: Object.freeze([]),
    bundlesByBlock: new Map(),
    stats: Object.freeze({
      totalLines: 0,
      policyLines: 0,
      parsedFrames: 0,
      malformedLines: 0,
      skippedOutOfFilter: 0,
      blocksCovered: 0,
      streamsCovered: Object.freeze([]),
    }),
  });
}

function readBoundedRegularUtf8File(
  filePath: string,
  maxBytes: number,
): { readonly available: boolean; readonly content: string; readonly truncated: boolean } {
  if (!existsSync(filePath)) {
    return { available: false, content: "", truncated: false };
  }
  const st = lstatSync(filePath);
  if (!st.isFile() || st.isSymbolicLink()) {
    return { available: false, content: "", truncated: false };
  }
  if (st.size <= maxBytes) {
    return { available: true, content: readFileSync(filePath, "utf8"), truncated: false };
  }
  const buf = Buffer.allocUnsafe(maxBytes);
  const fd = openSync(filePath, "r");
  let bytesRead = 0;
  try {
    bytesRead = readSync(fd, buf, 0, maxBytes, 0);
  } finally {
    closeSync(fd);
  }
  const raw = buf.subarray(0, bytesRead).toString("utf8");
  const lastNewline = raw.lastIndexOf("\n");
  return {
    available: true,
    content: lastNewline >= 0 ? raw.slice(0, lastNewline) : raw,
    truncated: true,
  };
}

/**
 * Read recorded `state-stream-frames.jsonl` directly from an explicit file path.
 */
export function readStateStreamReplayBundlesFromFile(
  filePath: string,
  opts?: {
    readonly targetBlocks?: ReadonlySet<number>;
    readonly fromBlock?: number;
    readonly toBlock?: number;
    readonly maxBytes?: number;
  },
): LoadedLiveRunStateStreamFrames {
  const resolved = resolve(filePath);
  const maxBytes = opts?.maxBytes ?? DEFAULT_STATE_STREAM_FRAMES_READ_MAX_BYTES;
  const loaded = readBoundedRegularUtf8File(resolved, maxBytes);
  if (!loaded.available) return emptyLoadedStateStreamFrames(null, resolved);
  const parsed = parseRecordedLiveStateStreamFramesJsonl(loaded.content, {
    targetBlocks: opts?.targetBlocks,
    fromBlock: opts?.fromBlock,
    toBlock: opts?.toBlock,
  });
  return Object.freeze({
    available: true,
    sourceRunId: null,
    sourcePath: resolved,
    truncated: loaded.truncated,
    bundles: parsed.bundles,
    bundlesByBlock: parsed.bundlesByBlock,
    stats: parsed.stats,
  });
}

/**
 * Read recorded `state-stream-frames.jsonl` for a live run (direct fs or read-only scoped sudo)
 * and parse into single-block `HistoricalStateStreamReplayBundle` objects.
 * Returns `available: false` cleanly for historical runs recorded before frame logging existed.
 */
export function readStateStreamReplayBundlesForRun(
  runInfo: ResolvedLiveRunInfo,
  opts?: {
    readonly targetBlocks?: ReadonlySet<number>;
    readonly fromBlock?: number;
    readonly toBlock?: number;
    readonly maxBytes?: number;
  },
): LoadedLiveRunStateStreamFrames {
  const maxBytes = opts?.maxBytes ?? DEFAULT_STATE_STREAM_FRAMES_READ_MAX_BYTES;
  const fullPath = join(runInfo.runDir, LIVE_RUN_STATE_STREAM_FRAMES_FILE);
  let loaded: { readonly available: boolean; readonly content: string; readonly truncated: boolean };

  if (!runInfo.usedSudoReader && isReadableDirectly(runInfo.runDir)) {
    loaded = readBoundedRegularUtf8File(fullPath, maxBytes);
  } else {
    const targetList =
      opts?.targetBlocks && opts.targetBlocks.size > 0
        ? JSON.stringify([...opts.targetBlocks].sort((a, b) => a - b))
        : "";
    loaded = runScopedSudoPythonJson<{
      readonly available: boolean;
      readonly content: string;
      readonly truncated: boolean;
    }>(SUDO_READ_STATE_STREAM_FRAMES_SCRIPT, [
      runInfo.runDir,
      LIVE_RUN_STATE_STREAM_FRAMES_FILE,
      String(maxBytes),
      targetList,
    ]);
  }
  if (!loaded.available) {
    return emptyLoadedStateStreamFrames(runInfo.runId, fullPath);
  }
  const parsed = parseRecordedLiveStateStreamFramesJsonl(loaded.content, {
    targetBlocks: opts?.targetBlocks,
    fromBlock: opts?.fromBlock,
    toBlock: opts?.toBlock,
  });
  return Object.freeze({
    available: true,
    sourceRunId: runInfo.runId,
    sourcePath: fullPath,
    truncated: loaded.truncated,
    bundles: parsed.bundles,
    bundlesByBlock: parsed.bundlesByBlock,
    stats: parsed.stats,
  });
}

/**
 * Best-effort read-only lookup of recorded `state-stream-frames.jsonl` bundles covering
 * specific target blocks across live runs under `runsRoot` (or a pinned `expectedRunId`).
 * Never throws if no live runs directory or frames file exists.
 */
export function findRecordedStateStreamBundlesForBlocks(input: {
  readonly targetBlocks: readonly number[];
  readonly runsRoot?: string;
  readonly expectedRunId?: string;
  readonly maxBytes?: number;
}): LoadedLiveRunStateStreamFrames {
  const uniqueBlocks = [...new Set(input.targetBlocks.filter((b) => Number.isSafeInteger(b) && b >= 1))];
  if (uniqueBlocks.length === 0) {
    return emptyLoadedStateStreamFrames();
  }
  const runsRoot = resolve(input.runsRoot ?? DEFAULT_MANUAL_LIVE_RUNS_ROOT);
  const targetSet = new Set<number>(uniqueBlocks);

  if (input.expectedRunId) {
    try {
      const runInfo = resolveLiveRunSelection({ spec: input.expectedRunId, runsRoot });
      return readStateStreamReplayBundlesForRun(runInfo, {
        targetBlocks: targetSet,
        maxBytes: input.maxBytes,
      });
    } catch {
      return emptyLoadedStateStreamFrames();
    }
  }

  let entries: readonly LiveRunCatalogEntry[];
  let usedSudoReader = false;
  try {
    const listed = listLiveRunCatalog(runsRoot);
    entries = listed.entries;
    usedSudoReader = listed.usedSudoReader;
  } catch {
    return emptyLoadedStateStreamFrames();
  }

  const overlapsTargetBlocks = (e: LiveRunCatalogEntry): boolean => {
    const fromB = e.windowFromBlock ?? e.observedMinBlock;
    const toB = e.windowToBlock ?? e.observedMaxBlock;
    if (fromB === null || toB === null) return false;
    const lo = Math.max(1, fromB - 1);
    const hi = toB + 2;
    for (const blk of targetSet) {
      if (blk >= lo && blk <= hi) return true;
    }
    return false;
  };

  const candidates = entries.filter(overlapsTargetBlocks).slice(0, 8);
  if (candidates.length === 0) {
    return emptyLoadedStateStreamFrames();
  }

  const remaining = new Set<number>(targetSet);
  const mergedByBlock = new Map<number, readonly HistoricalStateStreamReplayBundle[]>();
  const matchedRunIds: string[] = [];
  const matchedPaths: string[] = [];
  let anyAvailable = false;
  let anyTruncated = false;
  let totalLines = 0;
  let policyLines = 0;
  let parsedFrames = 0;
  let malformedLines = 0;
  let skippedOutOfFilter = 0;
  const streamsSet = new Set<string>();

  for (const entry of candidates) {
    if (remaining.size === 0) break;
    const runInfo: ResolvedLiveRunInfo = Object.freeze({
      ...entry,
      selector: "explicit" as const,
      usedSudoReader,
    });
    try {
      const res = readStateStreamReplayBundlesForRun(runInfo, {
        targetBlocks: remaining,
        maxBytes: input.maxBytes,
      });
      if (!res.available) continue;
      anyAvailable = true;
      if (res.truncated) anyTruncated = true;
      totalLines += res.stats.totalLines;
      policyLines += res.stats.policyLines;
      parsedFrames += res.stats.parsedFrames;
      malformedLines += res.stats.malformedLines;
      skippedOutOfFilter += res.stats.skippedOutOfFilter;
      for (const s of res.stats.streamsCovered) streamsSet.add(s);
      if (res.bundlesByBlock.size > 0) {
        matchedRunIds.push(entry.runId);
        if (res.sourcePath) matchedPaths.push(res.sourcePath);
        for (const [blk, list] of res.bundlesByBlock.entries()) {
          if (!mergedByBlock.has(blk)) {
            mergedByBlock.set(blk, list);
            remaining.delete(blk);
          }
        }
      }
    } catch {
      // Non-fatal: continue searching other runs.
    }
  }

  const mergedBundles: HistoricalStateStreamReplayBundle[] = [];
  for (const blk of [...mergedByBlock.keys()].sort((a, b) => a - b)) {
    mergedBundles.push(...mergedByBlock.get(blk)!);
  }
  return Object.freeze({
    available: anyAvailable,
    sourceRunId: matchedRunIds.length > 0 ? matchedRunIds.join(",") : null,
    sourcePath: matchedPaths.length > 0 ? matchedPaths.join(",") : null,
    truncated: anyTruncated,
    bundles: Object.freeze(mergedBundles),
    bundlesByBlock: mergedByBlock,
    stats: Object.freeze({
      totalLines,
      policyLines,
      parsedFrames,
      malformedLines,
      skippedOutOfFilter,
      blocksCovered: mergedByBlock.size,
      streamsCovered: Object.freeze([...streamsSet].sort()),
    }),
  });
}

function readOrderflowSegmentsInRangeWithIntegrity(
  journalDir: string,
  fromHeadBlock: number,
  toHeadBlock: number,
): {
  readonly records: OrderflowJournalRecord[];
  readonly integrity: OrderflowWindowIntegrityInput;
} {
  const minSeg = orderflowSegmentBaseBlock(Math.max(0, fromHeadBlock));
  const maxSeg = orderflowSegmentBaseBlock(Math.max(minSeg, toHeadBlock));
  const segNames: string[] = [];
  for (let b = minSeg; b <= maxSeg; b += ORDERFLOW_SEGMENT_BLOCKS) {
    segNames.push(orderflowSegmentFileName(b));
  }
  if (segNames.length === 0) {
    return { records: [], integrity: {} };
  }

  const records: OrderflowJournalRecord[] = [];
  let truncatedTailBytes = 0;
  let invalidRecordsSkipped = 0;
  const missingSegmentFiles: string[] = [];
  let ioErrorCount = 0;

  if (isReadableDirectly(journalDir)) {
    for (const name of segNames) {
      const p = join(journalDir, name);
      if (!existsSync(p)) {
        missingSegmentFiles.push(name);
        continue;
      }
      try {
        const stats = decodeOrderflowBufferWithStats(readFileSync(p));
        records.push(...stats.records);
        truncatedTailBytes += stats.truncatedTailBytes;
        invalidRecordsSkipped += stats.invalidRecordsSkipped;
      } catch {
        ioErrorCount++;
      }
    }
    return {
      records,
      integrity: {
        truncatedTailBytes,
        invalidRecordsSkipped,
        missingSegmentFiles:
          records.length > 0 && missingSegmentFiles.length < segNames.length ? missingSegmentFiles : [],
        ioErrorCount,
      },
    };
  }

  const encoded = runScopedSudoPythonJson<Record<string, string>>(SUDO_READ_SEGMENTS_SCRIPT, [
    journalDir,
    ...segNames,
  ]);
  for (const name of segNames) {
    const b64 = encoded[name];
    if (typeof b64 !== "string" || b64.length === 0) {
      missingSegmentFiles.push(name);
      continue;
    }
    try {
      const stats = decodeOrderflowBufferWithStats(Buffer.from(b64, "base64"));
      records.push(...stats.records);
      truncatedTailBytes += stats.truncatedTailBytes;
      invalidRecordsSkipped += stats.invalidRecordsSkipped;
    } catch {
      ioErrorCount++;
    }
  }
  return {
    records,
    integrity: {
      truncatedTailBytes,
      invalidRecordsSkipped,
      missingSegmentFiles:
        records.length > 0 && missingSegmentFiles.length < segNames.length ? missingSegmentFiles : [],
      ioErrorCount,
    },
  };
}

export function loadLiveRunOrderflowIndex(input: {
  readonly orderflowJournalDir?: string;
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly expectedBlockHashByBlock?: ReadonlyMap<number, string>;
  readonly expectedRunId?: string | null;
  readonly requireBlockSeal?: boolean;
}): IndexedOrderflowWindow | null {
  if (!Number.isSafeInteger(input.fromBlock) || !Number.isSafeInteger(input.toBlock) || input.toBlock < input.fromBlock) {
    return null;
  }
  const journalDir = resolve(input.orderflowJournalDir ?? DEFAULT_MANUAL_LIVE_ORDERFLOW_JOURNAL_DIR);
  try {
    const { records, integrity } = readOrderflowSegmentsInRangeWithIntegrity(
      journalDir,
      Math.max(0, input.fromBlock - 2),
      input.toBlock,
    );
    const hasAnyIntegrityIssue =
      (integrity.truncatedTailBytes ?? 0) > 0 ||
      (integrity.invalidRecordsSkipped ?? 0) > 0 ||
      (integrity.missingSegmentFiles?.length ?? 0) > 0 ||
      (integrity.ioErrorCount ?? 0) > 0;
    if (records.length === 0 && !hasAnyIntegrityIssue) return null;
    return indexOrderflowWindowRecords(records, {
      ...integrity,
      ...(input.expectedBlockHashByBlock ? { expectedBlockHashByBlock: input.expectedBlockHashByBlock } : {}),
      ...(input.expectedRunId ? { expectedRunId: input.expectedRunId } : {}),
      ...(input.requireBlockSeal ? { requireBlockSeal: true } : {}),
    });
  } catch {
    return indexOrderflowWindowRecords([], {
      ioErrorCount: 1,
      ...(input.expectedRunId ? { expectedRunId: input.expectedRunId } : {}),
      ...(input.requireBlockSeal ? { requireBlockSeal: true } : {}),
    });
  }
}

function readSqlLiveInputMeta(readyDir: string): {
  readonly inputPath: string;
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly edgeRows: number;
  readonly edgeSha256: string;
} | null {
  const inputPath = join(readyDir, "sql-live-input.json");
  if (!existsSync(inputPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(inputPath, "utf8")) as {
      swaps?: { fromBlock?: unknown; toBlock?: unknown; rows?: unknown; edgeSha256?: unknown };
    };
    const fromBlock = parseFiniteInt(parsed?.swaps?.fromBlock);
    const toBlock = parseFiniteInt(parsed?.swaps?.toBlock);
    const edgeRows = parseFiniteInt(parsed?.swaps?.rows) ?? 0;
    const edgeSha256 =
      typeof parsed?.swaps?.edgeSha256 === "string" && /^[0-9a-f]{64}$/i.test(parsed.swaps.edgeSha256)
        ? parsed.swaps.edgeSha256.toLowerCase()
        : "";
    if (fromBlock === null || toBlock === null || !edgeSha256) return null;
    return { inputPath, fromBlock, toBlock, edgeRows, edgeSha256 };
  } catch {
    return null;
  }
}

function streamReleaseArtifactsViaSudo(
  releaseDir: string,
  specs: readonly ReleaseStagingSpec[],
): Map<string, Buffer> {
  const buf = execFileSync(
    "sudo",
    ["-n", "python3", "-c", SUDO_STREAM_READY_SCRIPT, releaseDir, JSON.stringify(specs)],
    {
      maxBuffer: 512 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const allowSet = new Set(specs.map((s) => s.stagedName));
  const files = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 12 <= buf.length) {
    const nameLen = buf.readUInt32BE(offset);
    const dataLenBig = buf.readBigUInt64BE(offset + 4);
    const dataLen = Number(dataLenBig);
    offset += 12;
    assert(
      Number.isSafeInteger(dataLen) && offset + nameLen + dataLen <= buf.length,
      "Truncated live-run Ready stream frame",
    );
    const name = buf.subarray(offset, offset + nameLen).toString("utf8");
    offset += nameLen;
    const payload = buf.subarray(offset, offset + dataLen);
    offset += dataLen;
    if (allowSet.has(name)) {
      files.set(name, payload);
    }
  }
  assert(offset === buf.length, "Unexpected trailing bytes in live-run Ready stream");
  return files;
}

function assertStagedCompanionReceiptDigests(files: ReadonlyMap<string, Buffer>): void {
  const receiptBuf = files.get(PRODUCTION_RELEASE_ARTIFACT_SPECS.acceptanceReceiptFileName);
  if (!receiptBuf) return;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(receiptBuf.toString("utf8")) as Record<string, unknown>;
  } catch {
    return;
  }
  const checked = new Set<string>();
  const specsToCheck = [
    ...PRODUCTION_RELEASE_ARTIFACT_SPECS.companionArtifacts,
    ...getEffectiveReadyTableRegistry(),
  ];
  for (const spec of specsToCheck) {
    if (!spec.receiptField || checked.has(spec.readyFileName)) continue;
    checked.add(spec.readyFileName);
    const entry = parsed[spec.receiptField] as { sha256?: unknown } | undefined;
    const expectedSha =
      typeof entry?.sha256 === "string" && /^[a-f0-9]{64}$/i.test(entry.sha256)
        ? entry.sha256.toLowerCase()
        : null;
    if (!expectedSha) continue;
    const payload = files.get(spec.readyFileName);
    if (!payload) continue;
    const actualSha = createHash("sha256").update(payload).digest("hex");
    assert.equal(
      actualSha,
      expectedSha,
      `staged ${spec.readyFileName} SHA-256 mismatch against release acceptance receipt (${actualSha} !== ${expectedSha})`,
    );
  }
}

function hasCurrentStagedManifest(dir: string, edgeSha256: string): boolean {
  const p = join(dir, STAGED_READY_MANIFEST_FILE);
  if (!existsSync(p)) return false;
  try {
    const doc = JSON.parse(readFileSync(p, "utf8")) as {
      schemaVersion?: unknown;
      edgeSha256?: unknown;
      registryDigest?: unknown;
    };
    const expectedRegistryDigest = computeReadyTableRegistryDigest();
    return (
      doc.schemaVersion === 2 &&
      doc.edgeSha256 === edgeSha256 &&
      doc.registryDigest === expectedRegistryDigest
    );
  } catch {
    return false;
  }
}

function writeStagedManifestAtomic(
  dir: string,
  edgeSha256: string,
  releaseDir: string,
  stagedNames: readonly string[],
): void {
  const manifestPath = join(dir, STAGED_READY_MANIFEST_FILE);
  const tmpPath = `${manifestPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(
    tmpPath,
    JSON.stringify(
      {
        schemaVersion: 2,
        edgeSha256,
        registryDigest: computeReadyTableRegistryDigest(),
        releaseDir,
        stagedArtifacts: [...stagedNames].sort(),
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
  renameSync(tmpPath, manifestPath);
}

/**
 * Make the exact sealed release Ready + companion acceptance artifacts used by a live run
 * readable for replay triage & execution, driven strictly by the shared
 * `PRODUCTION_RELEASE_ARTIFACT_SPECS` contract.
 * - If `runtimeInputDir` is already directly readable, resolves companion artifacts in-place (0 copy).
 * - If it lives inside a root-owned sealed release (`0700`), streams all allowlisted non-secret
 *   Ready + companion artifacts (`runtime-input/*`, `edge-touch-bindings.ndjson.gz`,
 *   `claim-touch-bindings.ndjson.gz`, `claim-bindings.json`, `protocol-acceptance-receipt.json`)
 *   into an immutable content-addressed cache `<stageRootDir>/rel-<edgeSha256[:16]>` and upgrades
 *   pre-v2 cache directories missing companion artifacts automatically.
 */
export function stageLiveRunReadyInput(input: {
  readonly runInfo: Pick<ResolvedLiveRunInfo, "releaseDir" | "runtimeInputDir" | "runtimeInputEdgeSha256">;
  readonly stageRootDir: string;
  /** Optional seam for deterministic unit testing of root-owned release streaming & cache upgrade. */
  readonly streamFromRelease?: (
    releaseDir: string,
    specs: readonly ReleaseStagingSpec[],
  ) => ReadonlyMap<string, Buffer>;
}): StagedLiveRunReadyInput | null {
  const runtimeInputDir = input.runInfo.runtimeInputDir;
  const releaseDir = input.runInfo.releaseDir;
  if (!runtimeInputDir || !releaseDir) return null;

  const specs = listReleaseStagingSpecs();
  const directAcceptanceCandidate = join(releaseDir, PRODUCTION_RELEASE_ARTIFACT_SPECS.acceptanceDirRel);
  const readableAcceptanceDir = isReadableDirectly(directAcceptanceCandidate)
    ? directAcceptanceCandidate
    : null;

  // Fast path: directly readable runtime-input (tests or non-root release dir)
  const directInput = join(runtimeInputDir, "sql-live-input.json");
  if (!input.streamFromRelease && isReadableDirectly(directInput)) {
    const meta = readSqlLiveInputMeta(runtimeInputDir);
    if (!meta) return null;
    const artifacts = resolveReadyCompanionArtifacts({
      readyDir: runtimeInputDir,
      releaseDir,
      acceptanceDir: readableAcceptanceDir,
    });
    return Object.freeze({
      readyDir: runtimeInputDir,
      inputPath: meta.inputPath,
      fromBlock: meta.fromBlock,
      toBlock: meta.toBlock,
      edgeRows: meta.edgeRows,
      edgeSha256: meta.edgeSha256,
      releaseDir,
      acceptanceDir: readableAcceptanceDir,
      receiptPath: artifacts.receiptPath,
      edgeTouchBindingsPath: artifacts.edgeTouchBindingsPath,
      touchBindingsExpectedButMissing: artifacts.touchBindingsExpectedButMissing,
      reusedCache: true,
      usedSudoReader: false,
    });
  }

  const stageRoot = resolve(input.stageRootDir);
  mkdirSync(stageRoot, { recursive: true, mode: 0o700 });

  const knownSha = input.runInfo.runtimeInputEdgeSha256?.toLowerCase() ?? null;
  if (knownSha && /^[0-9a-f]{64}$/.test(knownSha)) {
    const cachedDir = join(stageRoot, `rel-${knownSha.slice(0, 16)}`);
    const cachedMeta = readSqlLiveInputMeta(cachedDir);
    if (cachedMeta && cachedMeta.edgeSha256 === knownSha) {
      const cachedArtifacts = resolveReadyCompanionArtifacts({
        readyDir: cachedDir,
        releaseDir,
        acceptanceDir: readableAcceptanceDir,
      });
      if (hasCurrentStagedManifest(cachedDir, knownSha) && !cachedArtifacts.touchBindingsExpectedButMissing) {
        return Object.freeze({
          readyDir: cachedDir,
          inputPath: cachedMeta.inputPath,
          fromBlock: cachedMeta.fromBlock,
          toBlock: cachedMeta.toBlock,
          edgeRows: cachedMeta.edgeRows,
          edgeSha256: cachedMeta.edgeSha256,
          releaseDir,
          acceptanceDir: readableAcceptanceDir,
          receiptPath: cachedArtifacts.receiptPath,
          edgeTouchBindingsPath: cachedArtifacts.edgeTouchBindingsPath,
          touchBindingsExpectedButMissing: cachedArtifacts.touchBindingsExpectedButMissing,
          reusedCache: true,
          usedSudoReader: false,
        });
      }
      // Legacy rel-<sha> cache dir missing companion artifacts (e.g. edge-touch-bindings.ndjson.gz / receipt):
      // atomically backfill companion artifacts from the sealed release and write v2 manifest.
      const companionSpecs = specs.filter((s) => !s.required);
      const fetched = (input.streamFromRelease ?? streamReleaseArtifactsViaSudo)(releaseDir, companionSpecs);
      assertStagedCompanionReceiptDigests(fetched);
      for (const [name, payload] of fetched.entries()) {
        const dest = join(cachedDir, name);
        if (!existsSync(dest)) {
          const tmpFile = `${dest}.tmp-${process.pid}-${Date.now()}`;
          writeFileSync(tmpFile, payload, { mode: 0o600 });
          renameSync(tmpFile, dest);
        }
      }
      const presentNames = specs
        .map((s) => s.stagedName)
        .filter((name) => existsSync(join(cachedDir, name)));
      writeStagedManifestAtomic(cachedDir, knownSha, releaseDir, presentNames);
      const upgradedArtifacts = resolveReadyCompanionArtifacts({
        readyDir: cachedDir,
        releaseDir,
        acceptanceDir: readableAcceptanceDir,
      });
      return Object.freeze({
        readyDir: cachedDir,
        inputPath: cachedMeta.inputPath,
        fromBlock: cachedMeta.fromBlock,
        toBlock: cachedMeta.toBlock,
        edgeRows: cachedMeta.edgeRows,
        edgeSha256: cachedMeta.edgeSha256,
        releaseDir,
        acceptanceDir: readableAcceptanceDir,
        receiptPath: upgradedArtifacts.receiptPath,
        edgeTouchBindingsPath: upgradedArtifacts.edgeTouchBindingsPath,
        touchBindingsExpectedButMissing: upgradedArtifacts.touchBindingsExpectedButMissing,
        reusedCache: true,
        usedSudoReader: true,
      });
    }
  }

  // Stream ALL allowlisted public Ready + companion acceptance artifacts from the sealed release.
  const files = (input.streamFromRelease ?? streamReleaseArtifactsViaSudo)(releaseDir, specs);
  assertStagedCompanionReceiptDigests(files);
  const sqlInputBuf = files.get("sql-live-input.json");
  if (!sqlInputBuf) return null;

  const parsedInp = JSON.parse(sqlInputBuf.toString("utf8")) as {
    swaps?: { fromBlock?: unknown; toBlock?: unknown; rows?: unknown; edgeSha256?: unknown };
  };
  const edgeSha =
    typeof parsedInp?.swaps?.edgeSha256 === "string" && /^[0-9a-f]{64}$/i.test(parsedInp.swaps.edgeSha256)
      ? parsedInp.swaps.edgeSha256.toLowerCase()
      : knownSha;
  if (!edgeSha) return null;

  const targetDir = join(stageRoot, `rel-${edgeSha.slice(0, 16)}`);
  const existingAfterRead = readSqlLiveInputMeta(targetDir);
  if (existingAfterRead && existingAfterRead.edgeSha256 === edgeSha) {
    for (const [name, payload] of files.entries()) {
      const dest = join(targetDir, name);
      if (!existsSync(dest)) {
        const tmpFile = `${dest}.tmp-${process.pid}-${Date.now()}`;
        writeFileSync(tmpFile, payload, { mode: 0o600 });
        renameSync(tmpFile, dest);
      }
    }
    const presentNames = specs
      .map((s) => s.stagedName)
      .filter((name) => existsSync(join(targetDir, name)));
    writeStagedManifestAtomic(targetDir, edgeSha, releaseDir, presentNames);
    const artifacts = resolveReadyCompanionArtifacts({
      readyDir: targetDir,
      releaseDir,
      acceptanceDir: readableAcceptanceDir,
    });
    return Object.freeze({
      readyDir: targetDir,
      inputPath: existingAfterRead.inputPath,
      fromBlock: existingAfterRead.fromBlock,
      toBlock: existingAfterRead.toBlock,
      edgeRows: existingAfterRead.edgeRows,
      edgeSha256: existingAfterRead.edgeSha256,
      releaseDir,
      acceptanceDir: readableAcceptanceDir,
      receiptPath: artifacts.receiptPath,
      edgeTouchBindingsPath: artifacts.edgeTouchBindingsPath,
      touchBindingsExpectedButMissing: artifacts.touchBindingsExpectedButMissing,
      reusedCache: true,
      usedSudoReader: true,
    });
  }

  const tmpDir = join(stageRoot, `.rel-${edgeSha.slice(0, 16)}.tmp-${process.pid}-${Date.now()}`);
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  try {
    for (const [name, payload] of files.entries()) {
      writeFileSync(join(tmpDir, name), payload, { mode: 0o600 });
    }
    writeStagedManifestAtomic(tmpDir, edgeSha, releaseDir, [...files.keys()]);
    try {
      renameSync(tmpDir, targetDir);
    } catch {
      // Another concurrent replay may have staged the identical immutable directory first.
      rmSync(tmpDir, { recursive: true, force: true });
    }
  } catch (err) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }

  const finalMeta = readSqlLiveInputMeta(targetDir);
  if (!finalMeta) return null;
  const finalArtifacts = resolveReadyCompanionArtifacts({
    readyDir: targetDir,
    releaseDir,
    acceptanceDir: readableAcceptanceDir,
  });
  return Object.freeze({
    readyDir: targetDir,
    inputPath: finalMeta.inputPath,
    fromBlock: finalMeta.fromBlock,
    toBlock: finalMeta.toBlock,
    edgeRows: finalMeta.edgeRows,
    edgeSha256: finalMeta.edgeSha256,
    releaseDir,
    acceptanceDir: readableAcceptanceDir,
    receiptPath: finalArtifacts.receiptPath,
    edgeTouchBindingsPath: finalArtifacts.edgeTouchBindingsPath,
    touchBindingsExpectedButMissing: finalArtifacts.touchBindingsExpectedButMissing,
    reusedCache: false,
    usedSudoReader: true,
  });
}

export function loadLiveRunVictimGroups(input: {
  readonly spec: string;
  readonly victimMode: LiveRunVictimMode;
  readonly runsRoot?: string;
  readonly orderflowJournalDir?: string;
  readonly limit?: number;
  readonly fromBlock?: number;
  readonly toBlock?: number;
  readonly includeFilteredDrops?: boolean;
}): LoadedLiveRunVictims {
  assert(
    input.victimMode === "bundled" || input.victimMode === "seen",
    `Invalid --victim-mode: ${String(input.victimMode)} (expected bundled or seen)`,
  );
  const runInfo = resolveLiveRunSelection({
    spec: input.spec,
    runsRoot: input.runsRoot,
  });

  const shadowFiles = readShadowFilesForRun(runInfo);
  const shadowSources: ShadowSubmissionSourceInput[] = shadowFiles.map((sf) => ({
    label: sf.channel,
    content: sf.content,
  }));

  const bundledGroups = parseShadowSubmissionGroupsFromContents(shadowSources, {
    fromBlock: input.fromBlock,
    toBlock: input.toBlock,
    limit: input.victimMode === "bundled" ? input.limit : undefined,
  });

  // Compute tight observed block window of this run so `--victim-mode seen` on a stopped run
  // never bleeds into a later live run sharing `/opt/mev-cloud/manual-live/orderflow-journal`.
  const shadowMinBlk =
    bundledGroups.length > 0 ? Math.min(...bundledGroups.map((g) => g.minTargetBlock)) : null;
  const shadowMaxBlk =
    bundledGroups.length > 0 ? Math.max(...bundledGroups.map((g) => g.maxTargetBlock)) : null;

  const naturalFrom =
    runInfo.windowFromBlock ?? runInfo.observedMinBlock ?? (shadowMinBlk !== null ? shadowMinBlk - 1 : null);
  const naturalTo =
    runInfo.observedMaxBlock ??
    (runInfo.permitStatus === "stopped" && shadowMaxBlk !== null ? shadowMaxBlk : null) ??
    runInfo.windowToBlock ??
    shadowMaxBlk;

  const effectiveFromBlock = input.fromBlock ?? naturalFrom;
  const effectiveToBlock = input.toBlock ?? naturalTo;

  if (input.victimMode === "bundled") {
    return Object.freeze({
      runInfo,
      victimMode: "bundled" as const,
      groups: Object.freeze(bundledGroups),
      effectiveFromBlock,
      effectiveToBlock,
      stats: Object.freeze({
        shadowFilesRead: Object.freeze(shadowFiles.map((s) => s.file)),
        bundledVictims: bundledGroups.length,
        seenAdmittedVictimsInWindow: 0,
        seenFilteredDropVictimsInWindow: 0,
        seenOnlyVictims: 0,
        totalVictims: bundledGroups.length,
      }),
    });
  }

  // `--victim-mode seen`: union of bundled victims + all admitted victims observed in orderflow journal
  // during this run's block window.
  const journalDir = resolve(input.orderflowJournalDir ?? DEFAULT_MANUAL_LIVE_ORDERFLOW_JOURNAL_DIR);
  const byVictim = new Map<string, ShadowSubmissionGroup>();
  for (const grp of bundledGroups) {
    byVictim.set(grp.victimTxHash.toLowerCase(), grp);
  }

  let seenAdmittedCount = 0;
  let seenFilteredDropCount = 0;
  let seenStateStreamAddressesCount = 0;
  let journalGapMarkersCount = 0;
  const seenOnlyGroups: ShadowSubmissionGroup[] = [];

  if (effectiveFromBlock !== null && effectiveToBlock !== null && effectiveToBlock >= effectiveFromBlock) {
    const { records } = readOrderflowSegmentsInRangeWithIntegrity(
      journalDir,
      Math.max(0, effectiveFromBlock - 2),
      effectiveToBlock,
    );
    interface SeenTxAcc {
      readonly txHash: string;
      minTargetBlock: number;
      maxTargetBlock: number;
      readonly sources: Set<string>;
      readonly firstSeenAtMs: number;
    }
    const seenMap = new Map<string, SeenTxAcc>();
    for (const rec of records) {
      if (rec.kind === "head_observed" || rec.kind === "block_window_sealed" || rec.kind === "block_window_integrity") continue;
      if (rec.kind === "state_stream_address_observed") {
        if (rec.targetBlock >= effectiveFromBlock && rec.targetBlock <= effectiveToBlock + 1) {
          seenStateStreamAddressesCount++;
        }
        continue;
      }
      if (rec.kind === "journal_gap_marker") {
        if (rec.headBlock + 1 >= effectiveFromBlock && rec.headBlock <= effectiveToBlock) {
          journalGapMarkersCount++;
        }
        continue;
      }
      if (rec.kind !== "tx_admitted" && rec.kind !== "tx_filtered_drop") continue;
      if (rec.kind === "tx_filtered_drop" && !input.includeFilteredDrops) continue;
      const targetBlock = rec.headBlock + 1;
      if (targetBlock < effectiveFromBlock || targetBlock > effectiveToBlock + 1) continue;
      if (runInfo.startedAtMs !== null && rec.seenAtMs + 60_000 < runInfo.startedAtMs) continue;
      if (
        runInfo.endedAtMs !== null &&
        runInfo.permitStatus === "stopped" &&
        rec.seenAtMs > runInfo.endedAtMs + 60_000
      ) {
        continue;
      }
      if (rec.kind === "tx_admitted") seenAdmittedCount++;
      else seenFilteredDropCount++;
      const hash = rec.hash.toLowerCase();
      const existing = seenMap.get(hash);
      if (!existing) {
        seenMap.set(hash, {
          txHash: hash,
          minTargetBlock: targetBlock,
          maxTargetBlock: targetBlock,
          sources: new Set([rec.source]),
          firstSeenAtMs: rec.seenAtMs,
        });
      } else {
        if (targetBlock < existing.minTargetBlock) existing.minTargetBlock = targetBlock;
        if (targetBlock > existing.maxTargetBlock) existing.maxTargetBlock = targetBlock;
        existing.sources.add(rec.source);
      }
    }

    for (const acc of seenMap.values()) {
      if (byVictim.has(acc.txHash)) continue;
      seenOnlyGroups.push(
        Object.freeze({
          victimTxHash: acc.txHash,
          submissionCount: 0,
          modes: Object.freeze(["seen-no-bundle"]),
          waves: Object.freeze([]),
          minTargetBlock: acc.minTargetBlock,
          maxTargetBlock: acc.maxTargetBlock,
          bestBidTargetBlock: acc.maxTargetBlock,
          bestBidWei: "0",
          bestBidGrossWei: "0",
          bestBidNetWei: "0",
          bestBidGasUsed: "0",
          bestBidBaseGasCostWei: "0",
          bestBidAmountInWeth: "0",
          maxGrossWei: "0",
          fastestEvalMs: null,
          edgeIds: Object.freeze([]),
          victimOrigin: "seen-only" as const,
          channels: Object.freeze([...acc.sources].sort()),
          bestBidLoweredMode: null,
          bestBidSubmittedAtMs: acc.firstSeenAtMs,
        }),
      );
    }
  }

  seenOnlyGroups.sort((a, b) => b.maxTargetBlock - a.maxTargetBlock || a.victimTxHash.localeCompare(b.victimTxHash));
  // Keep bundled victims first (newest first), followed by seen-only victims (newest first)
  // so `--limit N` never crowds out our actually-submitted bundles.
  const mergedAll = [...bundledGroups, ...seenOnlyGroups];
  const finalGroups = input.limit !== undefined ? mergedAll.slice(0, input.limit) : mergedAll;
  const finalBundled = finalGroups.filter((g) => (g.victimOrigin ?? "bundled") === "bundled").length;
  const finalSeenOnly = finalGroups.length - finalBundled;

  return Object.freeze({
    runInfo,
    victimMode: "seen" as const,
    groups: Object.freeze(finalGroups),
    effectiveFromBlock,
    effectiveToBlock,
    stats: Object.freeze({
      shadowFilesRead: Object.freeze(shadowFiles.map((s) => s.file)),
      bundledVictims: finalBundled,
      seenAdmittedVictimsInWindow: seenAdmittedCount,
      seenFilteredDropVictimsInWindow: seenFilteredDropCount,
      seenOnlyVictims: finalSeenOnly,
      totalVictims: finalGroups.length,
      seenStateStreamAddressesInWindow: seenStateStreamAddressesCount,
      journalGapMarkersInWindow: journalGapMarkersCount,
    }),
  });
}
