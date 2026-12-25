import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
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
  listStateStreamFrameSegmentFiles,
  listStateStreamFrameSegmentsWithIndices,
  parseRecordedLiveStateStreamFramesFiles,
  StateStreamFramesStreamParser,
  type HistoricalStateStreamReplayBundle,
  type ParsedRecordedLiveStateStreamFrames,
  type RecorderCloseMarker,
  type RecordedFrameLifecycleEvent,
  type RecordedUnparentedFrame,
  type StateStreamRecordingCompletenessStatus,
  type StateStreamRecordingGapRecord,
} from "./backrun/state-stream-historical-replay.js";
import {
  buildFlightRecorderSqliteIndex,
  listFlightRecorderSegmentFiles,
  openNodeSqliteDatabase,
  STAGE_ID,
  STAGE_NAME_BY_ID,
  STALL_CODE,
  STALL_NAME_BY_CODE,
} from "./backrun/victim-flight-recorder.js";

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

export type LiveRunVictimMode = "bundled" | "seen" | "block-bribed-atomic";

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
  /** Target-block window bounds (`permit.firstTargetBlock..lastTargetBlock`, fallback `windowFromBlock+1..windowToBlock+1`). */
  readonly targetWindowFromBlock?: number | null;
  readonly targetWindowToBlock?: number | null;
  readonly observedMinBlock: number | null;
  readonly observedMaxBlock: number | null;
  readonly shadowFilesPresent: readonly string[];
  readonly releaseDir?: string | null;
  readonly releaseSha256?: string | null;
  readonly runtimeInputDir?: string | null;
  readonly runtimeInputEdgeSha256?: string | null;
  readonly hasLocalOrderflowJournal?: boolean;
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
  readonly segmentFilesRead?: readonly string[];
  readonly bundles: readonly HistoricalStateStreamReplayBundle[];
  readonly bundlesByBlock: ReadonlyMap<number, readonly HistoricalStateStreamReplayBundle[]>;
  readonly unparentedFrames?: readonly RecordedUnparentedFrame[];
  readonly lifecycleByKey?: ReadonlyMap<string, readonly RecordedFrameLifecycleEvent[]>;
  readonly missingLifecycleKeys?: readonly string[];
  readonly closeMarker?: RecorderCloseMarker;
  readonly recordingGaps?: readonly StateStreamRecordingGapRecord[];
  readonly incompleteRanges?: readonly StateStreamRecordingGapRecord[];
  readonly hasIncompleteData?: boolean;
  readonly completenessStatus?: StateStreamRecordingCompletenessStatus;
  readonly stats: ParsedRecordedLiveStateStreamFrames["stats"];
}

export interface FlightRecorderStageEvent {
  readonly stageId: number;
  readonly stageName: string;
  readonly stallCode: number;
  readonly stallName: string;
  readonly elapsedUs: number;
  readonly timestampMs: number;
  readonly detail: Record<string, unknown>;
}

export interface FlightRecorderRunTrace {
  readonly traceId: number;
  readonly traceKey: string;
  readonly kind: "victim_tx" | "state_stream";
  readonly source: string;
  readonly victimTxHash?: string;
  /** 20-byte lowercase `0x` + 40-hex prefix (present even on zero-payload S0/S1/S2 drops). */
  readonly victimKeyPrefix?: string;
  readonly streamName?: string;
  readonly streamSeq?: number;
  readonly targetBlock: number;
  readonly parentBlockHash?: string;
  readonly outcome: string;
  readonly terminalStage: string;
  readonly terminalStageId: number;
  readonly stallCode: number;
  readonly stallName: string;
  readonly totalMs: number;
  readonly timingsMs: Record<string, number>;
  readonly receivedAtMs?: number;
  readonly submitted: boolean;
  readonly grossProfitWei?: string;
  readonly coinbaseBidWei?: string;
  readonly netProfitWei?: string;
  readonly gasUsed?: string;
  readonly edgeIds?: readonly string[];
  readonly uncoveredAddresses?: readonly string[];
  readonly waterfall: readonly FlightRecorderStageEvent[];
  readonly anchors?: Record<string, unknown>;
  readonly rawPayload?: Record<string, unknown>;
}

export interface LoadedLiveRunFlightRecorder {
  readonly available: boolean;
  readonly sourceMode: "flight-recorder" | "absent";
  readonly dbPath: string | null;
  readonly traces: readonly FlightRecorderRunTrace[];
  readonly byVictimTxHash: ReadonlyMap<string, FlightRecorderRunTrace>;
  /** 20-byte `0x`+40-hex prefix index so zero-payload S0/S1/S2 drops match full 32-byte tx hashes. */
  readonly byVictimKeyPrefix: ReadonlyMap<string, FlightRecorderRunTrace>;
  readonly byTargetBlock: ReadonlyMap<number, readonly FlightRecorderRunTrace[]>;
  readonly preQueueDropsBySource: ReadonlyMap<string, number>;
  readonly stateStreamPricedAddressesByBlock: ReadonlyMap<number, ReadonlySet<string>>;
}

/** Look up a FlightRecorder trace by full 32-byte victim txHash, falling back to 20-byte prefix (zero-payload S0/S1/S2 drops). */
export function lookupFlightRecorderTrace(
  flightRecorder: LoadedLiveRunFlightRecorder,
  victimTxHash: string | null | undefined,
): FlightRecorderRunTrace | undefined {
  if (!victimTxHash) return undefined;
  const low = victimTxHash.toLowerCase();
  const exact = flightRecorder.byVictimTxHash.get(low);
  if (exact) return exact;
  if (low.length >= 42 && low.startsWith("0x")) {
    return flightRecorder.byVictimKeyPrefix.get(low.slice(0, 42));
  }
  return undefined;
}

export interface FlightRecorderStallSummary {
  readonly totalTraces: number;
  readonly submittedCount: number;
  readonly bySource: Readonly<Record<string, number>>;
  readonly byStage: Readonly<Record<string, number>>;
  readonly byStall: Readonly<Record<string, number>>;
  readonly latencyMs: {
    readonly stateStreamP50: number | null;
    readonly stateStreamP90: number | null;
    readonly backrunP50: number | null;
    readonly backrunP90: number | null;
  };
}

export interface LoadedLiveRunVictims {
  readonly runInfo: ResolvedLiveRunInfo;
  readonly victimMode: LiveRunVictimMode;
  readonly groups: readonly ShadowSubmissionGroup[];
  readonly effectiveFromBlock: number | null;
  readonly effectiveToBlock: number | null;
  readonly stats: {
    readonly sourceMode?: "flight-recorder" | "legacy-run-artifacts";
    readonly flightRecorderTracesCount?: number;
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
    accessSync(path, fsConstants.R_OK | fsConstants.X_OK);
    return true;
  } catch {
    try {
      if (!statSync(path).isDirectory()) {
        accessSync(path, fsConstants.R_OK);
        return true;
      }
    } catch {
      // unreadable
    }
    return false;
  }
}

function isDirectoryDirectly(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isDirectory();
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
  const contract = readJsonSafe("run-contract.json");
  const shadowFilesPresent = getLiveRunVictimShadowSpecs()
    .map((s) => s.file)
    .filter((f) => existsSync(join(runDir, f)));
  const eventsPath = join(runDir, "events.jsonl");
  const evBounds = existsSync(eventsPath)
    ? parseObservedBlockBoundsFromEvents(readFileSync(eventsPath, "utf8"))
    : { minBlock: null, maxBlock: null, maxTsMs: null };

  const winFrom = parseFiniteInt(win?.from) ?? (permit.firstTargetBlock !== null && permit.firstTargetBlock > 1 ? permit.firstTargetBlock - 1 : null);
  const winTo = parseFiniteInt(win?.to) ?? (permit.lastTargetBlock !== null && permit.lastTargetBlock > 500 ? permit.lastTargetBlock - 1 : null);
  const winAlreadyTargetIndexed =
    winFrom !== null && permit.firstTargetBlock !== null && winFrom === permit.firstTargetBlock;
  const winTargetFrom =
    winFrom !== null && winFrom > 0 ? (winAlreadyTargetIndexed ? winFrom : winFrom + 1) : null;
  const winTargetTo =
    winTo !== null && winTo > 0 ? (winAlreadyTargetIndexed ? winTo : winTo + 1) : null;
  const targetWinFrom = permit.firstTargetBlock ?? winTargetFrom;
  const targetWinTo =
    winTargetTo !== null && permit.lastTargetBlock !== null
      ? Math.min(permit.lastTargetBlock, winTargetTo)
      : (winTargetTo ?? permit.lastTargetBlock);
  const strategy = typeof req?.strategy === "string" ? req.strategy : permit.mode;

  let releaseDir: string | null = null;
  let runtimeInputDir: string | null = null;
  let runtimeInputEdgeSha256: string | null = null;
  const candidateReleaseDirs: string[] = [];
  const profilePath = typeof req?.profilePath === "string" ? req.profilePath.trim() : "";
  if (profilePath && basename(profilePath) === "profile.json") {
    candidateReleaseDirs.push(dirname(profilePath));
  }
  const contractReleaseDir = typeof contract?.releaseDir === "string" ? contract.releaseDir.trim() : "";
  if (contractReleaseDir) candidateReleaseDirs.push(contractReleaseDir);
  const reqReleaseDir = typeof req?.releaseDir === "string" ? req.releaseDir.trim() : "";
  if (reqReleaseDir) candidateReleaseDirs.push(reqReleaseDir);

  for (const rel of candidateReleaseDirs) {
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
      break;
    }
  }
  if (releaseDir === null && (contractReleaseDir || reqReleaseDir)) {
    releaseDir = contractReleaseDir || reqReleaseDir;
  }

  const rawReleaseSha256 =
    typeof req?.releaseSha256 === "string" && /^[0-9a-f]{64}$/i.test(req.releaseSha256.trim())
      ? req.releaseSha256.trim().toLowerCase()
      : typeof contract?.releaseSha256 === "string" && /^[0-9a-f]{64}$/i.test(contract.releaseSha256.trim())
        ? contract.releaseSha256.trim().toLowerCase()
        : null;
  const releaseSha256 = rawReleaseSha256;
  const hasLocalOrderflowJournal = isDirectoryDirectly(join(runDir, "orderflow-journal"));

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
    targetWindowFromBlock: targetWinFrom,
    targetWindowToBlock: targetWinTo,
    observedMinBlock: evBounds.minBlock,
    observedMaxBlock: evBounds.maxBlock,
    shadowFilesPresent: Object.freeze(shadowFilesPresent),
    releaseDir,
    releaseSha256,
    runtimeInputDir,
    runtimeInputEdgeSha256,
    hasLocalOrderflowJournal,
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
    contract = rj("run-contract.json") or {}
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
    win_already_target = (wf is not None and first_t is not None and wf == first_t)
    win_tf = (wf if win_already_target else wf + 1) if (wf is not None and wf > 0) else None
    win_tt = (wt if win_already_target else wt + 1) if (wt is not None and wt > 0) else None
    twf = first_t if first_t is not None else win_tf
    twt = min(last_t, win_tt) if (last_t is not None and win_tt is not None) else (win_tt if win_tt is not None else last_t)
    rel_dir = ri_dir = edge_sha = None
    cand_rels = []
    prof_p = req.get("profilePath")
    if isinstance(prof_p, str) and os.path.basename(prof_p) == "profile.json":
        cand_rels.append(os.path.dirname(prof_p))
    c_rel = contract.get("releaseDir")
    if isinstance(c_rel, str) and c_rel.strip():
        cand_rels.append(c_rel.strip())
    r_rel = req.get("releaseDir")
    if isinstance(r_rel, str) and r_rel.strip():
        cand_rels.append(r_rel.strip())
    for cand_rel in cand_rels:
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
            break
    if rel_dir is None:
        if isinstance(c_rel, str) and c_rel.strip():
            rel_dir = c_rel.strip()
        elif isinstance(r_rel, str) and r_rel.strip():
            rel_dir = r_rel.strip()
    def norm_sha(val):
        if not isinstance(val, str):
            return None
        s = val.strip().lower()
        return s if len(s) == 64 and all(ch in "0123456789abcdef" for ch in s) else None
    rel_sha = norm_sha(req.get("releaseSha256")) or norm_sha(contract.get("releaseSha256"))
    has_local_journal = os.path.isdir(os.path.join(d, "orderflow-journal"))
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
        "targetWindowFromBlock": twf,
        "targetWindowToBlock": twt,
        "observedMinBlock": min_b,
        "observedMaxBlock": max_b,
        "shadowFilesPresent": shadows,
        "releaseDir": rel_dir,
        "releaseSha256": rel_sha,
        "runtimeInputDir": ri_dir,
        "runtimeInputEdgeSha256": edge_sha,
        "hasLocalOrderflowJournal": has_local_journal,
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

const SUDO_STATE_STREAM_CHUNK_BYTES = 8 * 1024 * 1024;

const SUDO_LIST_STATE_STREAM_SEGMENTS_SCRIPT = `
import json, os, re, sys
run_dir = os.path.realpath(sys.argv[1])
name = sys.argv[2]
if name != "state-stream-frames.jsonl" or "/" in name or "\\\\" in name or ".." in name:
    print(json.dumps({"available": False, "segments": []}))
    sys.exit(0)
seg_re = re.compile(r"^state-stream-frames\\.(\\d{4,})\\.jsonl$")
seg_list = []
try:
    for entry in os.listdir(run_dir):
        idx = -1
        if entry == name:
            idx = 0
        else:
            m = seg_re.match(entry)
            if not m:
                continue
            idx = int(m.group(1))
        p = os.path.join(run_dir, entry)
        if not os.path.isfile(p) or os.path.islink(p):
            continue
        real_p = os.path.realpath(p)
        if not real_p.startswith(run_dir + os.sep):
            continue
        seg_list.append({"index": idx, "name": entry, "path": real_p, "size": os.path.getsize(real_p)})
except Exception:
    print(json.dumps({"available": False, "segments": []}))
    sys.exit(0)
if not seg_list:
    print(json.dumps({"available": False, "segments": []}))
    sys.exit(0)
seg_list.sort(key=lambda item: (item["index"], item["path"]))
print(json.dumps({"available": True, "segments": seg_list}))
`;

const SUDO_READ_STATE_STREAM_SEGMENT_CHUNK_SCRIPT = `
import os, re, sys
run_dir = os.path.realpath(sys.argv[1])
seg_name = sys.argv[2]
offset = int(sys.argv[3])
length = int(sys.argv[4])
if not re.match(r"^state-stream-frames(?:\\.\\d{4,})?\\.jsonl$", seg_name) or "/" in seg_name or "\\\\" in seg_name or ".." in seg_name:
    sys.exit(2)
p = os.path.join(run_dir, seg_name)
if not os.path.isfile(p) or os.path.islink(p):
    sys.exit(3)
real_p = os.path.realpath(p)
if not real_p.startswith(run_dir + os.sep):
    sys.exit(4)
with open(real_p, "rb") as fh:
    fh.seek(max(0, offset))
    data = fh.read(max(0, min(length, 16 * 1024 * 1024)))
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()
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

const SUDO_PROBE_DIR_EXISTS_SCRIPT = `
import json, os, sys
out = {}
for p in sys.argv[1:]:
    out[p] = os.path.isdir(p)
print(json.dumps(out))
`;

const SUDO_FLIGHT_RECORDER_INSPECT_SCRIPT = `
import json, os, re, sys
run_dir = os.path.realpath(sys.argv[1])
if not os.path.isdir(run_dir):
    print(json.dumps({"mode": "absent"}))
    sys.exit(0)
seg_re = re.compile(r"^traces-(\\d+)\\.frbin(?:\\.zst)?$")
nested_dir = os.path.join(run_dir, "flight-recorder")
nested_db = os.path.join(nested_dir, "index.sqlite")
flat_db = os.path.join(run_dir, "flight-recorder.sqlite")

def safe_regular(path, root):
    if not os.path.isfile(path) or os.path.islink(path):
        return None
    rp = os.path.realpath(path)
    if not rp.startswith(root + os.sep):
        return None
    return rp

segments = []
max_seg_mtime = 0.0
if os.path.isdir(nested_dir) and not os.path.islink(nested_dir):
    real_nested = os.path.realpath(nested_dir)
    if real_nested.startswith(run_dir + os.sep):
        by_idx = {}
        try:
            for name in sorted(os.listdir(real_nested)):
                m = seg_re.match(name)
                if not m:
                    continue
                rp = safe_regular(os.path.join(real_nested, name), real_nested)
                if not rp:
                    continue
                idx = int(m.group(1))
                st = os.stat(rp)
                if idx not in by_idx or not name.endswith(".zst"):
                    by_idx[idx] = {"index": idx, "name": name, "size": st.st_size, "mtime": st.st_mtime}
        except Exception:
            pass
        segments = [by_idx[k] for k in sorted(by_idx.keys())]
        for s in segments:
            if s["mtime"] > max_seg_mtime:
                max_seg_mtime = s["mtime"]
        rp_db = safe_regular(nested_db, real_nested)
        if rp_db:
            st_db = os.stat(rp_db)
            if st_db.st_size > 0 and (len(segments) == 0 or st_db.st_mtime >= max_seg_mtime):
                print(json.dumps({"mode": "sqlite", "dbRel": "flight-recorder/index.sqlite", "dbPath": rp_db}))
                sys.exit(0)
        if segments:
            print(json.dumps({
                "mode": "segments",
                "dbPath": nested_db,
                "segments": [{"name": s["name"], "size": s["size"]} for s in segments],
            }))
            sys.exit(0)

rp_flat = safe_regular(flat_db, run_dir)
if rp_flat and os.stat(rp_flat).st_size > 0:
    print(json.dumps({"mode": "sqlite", "dbRel": "flight-recorder.sqlite", "dbPath": rp_flat}))
    sys.exit(0)
print(json.dumps({"mode": "absent"}))
`;

const SUDO_FLIGHT_RECORDER_READ_SQLITE_SCRIPT = `
import json, os, sqlite3, sys
run_dir = os.path.realpath(sys.argv[1])
db_rel = sys.argv[2]
if db_rel not in ("flight-recorder/index.sqlite", "flight-recorder.sqlite"):
    sys.exit(2)
p = os.path.join(run_dir, db_rel)
if not os.path.isfile(p) or os.path.islink(p):
    sys.exit(3)
real_p = os.path.realpath(p)
if not real_p.startswith(run_dir + os.sep):
    sys.exit(4)
conn = sqlite3.connect(f"file:{real_p}?mode=ro", uri=True)
try:
    cur = conn.cursor()
    cols = [
        "trace_id", "timestamp_ns", "elapsed_us", "target_block", "stage_id", "stage_name",
        "source_name", "stall_code", "stall_name", "is_terminal", "victim_key",
        "victim_tx_hash", "stream_name", "stream_seq", "outcome", "gross_wei", "net_wei", "payload_json",
    ]
    cur.execute(
        "SELECT " + ", ".join(cols) + " FROM trace_events ORDER BY trace_id ASC, id ASC"
    )
    for row in cur:
        obj = {cols[i]: row[i] for i in range(len(cols))}
        sys.stdout.write(json.dumps(obj, separators=(",", ":")) + "\\n")
    sys.stdout.flush()
finally:
    conn.close()
`;

const SUDO_FLIGHT_RECORDER_READ_SEGMENT_CHUNK_SCRIPT = `
import os, re, sys
run_dir = os.path.realpath(sys.argv[1])
seg_name = sys.argv[2]
offset = int(sys.argv[3])
length = int(sys.argv[4])
if not re.match(r"^traces-\\d+\\.frbin(?:\\.zst)?$", seg_name) or "/" in seg_name or "\\\\" in seg_name or ".." in seg_name:
    sys.exit(2)
fr_dir = os.path.join(run_dir, "flight-recorder")
if not os.path.isdir(fr_dir) or os.path.islink(fr_dir):
    sys.exit(3)
real_fr = os.path.realpath(fr_dir)
if not real_fr.startswith(run_dir + os.sep):
    sys.exit(4)
p = os.path.join(real_fr, seg_name)
if not os.path.isfile(p) or os.path.islink(p):
    sys.exit(5)
real_p = os.path.realpath(p)
if not real_p.startswith(real_fr + os.sep):
    sys.exit(6)
with open(real_p, "rb") as fh:
    fh.seek(max(0, offset))
    data = fh.read(max(0, min(length, 16 * 1024 * 1024)))
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()
`;

const SUDO_STREAM_FILTERED_LINES_SCRIPT = `
import os, re, sys
run_dir = os.path.realpath(sys.argv[1])
target = sys.argv[2]
flt = sys.argv[3]
if not os.path.isdir(run_dir):
    sys.exit(0)

paths = []
if target == "events":
    p = os.path.join(run_dir, "events.jsonl")
    if os.path.isfile(p) and not os.path.islink(p):
        rp = os.path.realpath(p)
        if rp.startswith(run_dir + os.sep):
            paths.append(rp)
elif target == "state-stream-frames":
    seg_re = re.compile(r"^state-stream-frames\\.(\\d{4,})\\.jsonl$")
    segs = []
    try:
        for entry in os.listdir(run_dir):
            if entry == "state-stream-frames.jsonl":
                idx = 0
            else:
                m = seg_re.match(entry)
                if not m:
                    continue
                idx = int(m.group(1))
            p = os.path.join(run_dir, entry)
            if not os.path.isfile(p) or os.path.islink(p):
                continue
            rp = os.path.realpath(p)
            if not rp.startswith(run_dir + os.sep):
                continue
            segs.append((idx, rp))
    except Exception:
        sys.exit(0)
    segs.sort(key=lambda item: (item[0], item[1]))
    paths = [rp for _, rp in segs]
else:
    sys.exit(2)

def matches(line):
    if flt == "block_scan_result":
        return '"block_scan_result"' in line
    if flt == "frame_lifecycle_facts":
        return '"frame_lifecycle"' in line and '"recordingFacts"' in line
    if flt == "priced_or_diff":
        return '"pricedAddresses"' in line or '"mergedStateDiff"' in line or '"stateDiff"' in line
    if flt == "builder_stats":
        return "builder_stats_snapshot" in line
    return False

out = sys.stdout
for rp in paths:
    try:
        with open(rp, "r", encoding="utf-8", errors="replace") as fh:
            for raw in fh:
                if matches(raw):
                    out.write(raw if raw.endswith("\\n") else raw + "\\n")
    except Exception:
        continue
out.flush()
`;

export type LiveRunSudoFilteredTarget = "events" | "state-stream-frames";
export type LiveRunSudoLineFilter =
  | "block_scan_result"
  | "frame_lifecycle_facts"
  | "priced_or_diff"
  | "builder_stats";

/**
 * Strictly read-only `sudo -n` streaming reader for allowlisted JSONL files inside `0700` live
 * run directories (`events.jsonl`, `state-stream-frames*.jsonl`). Filters lines in bounded memory,
 * rejects symlinks / path escapes, and never reads or prints credentials.
 */
export async function streamLiveRunFilteredLinesViaSudo(input: {
  readonly runDir: string;
  readonly target: LiveRunSudoFilteredTarget;
  readonly filter: LiveRunSudoLineFilter;
  readonly onLine: (line: string) => void;
}): Promise<boolean> {
  return new Promise<boolean>((resolveOk) => {
    let child: ChildProcess;
    try {
      child = spawn(
        "sudo",
        [
          "-n",
          "python3",
          "-c",
          SUDO_STREAM_FILTERED_LINES_SCRIPT,
          resolve(input.runDir),
          input.target,
          input.filter,
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
    } catch {
      resolveOk(false);
      return;
    }
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      resolveOk(ok);
    };
    const stdout = child.stdout;
    if (!stdout) {
      finish(false);
      return;
    }
    const rl = createInterface({ input: stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      try {
        input.onLine(line);
      } catch {
        // individual line errors are non-fatal
      }
    });
    child.on("error", () => {
      rl.close();
      finish(false);
    });
    child.on("close", (code) => {
      rl.close();
      finish(code === 0);
    });
  });
}

function listLiveRunCatalog(runsRoot: string): { entries: readonly LiveRunCatalogEntry[]; usedSudoReader: boolean } {
  if (isReadableDirectly(runsRoot)) {
    const names = readdirSync(runsRoot)
      .filter((n) => n.startsWith("live-"))
      .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    const hasUnreadableChild = names.some((name) => !isReadableDirectly(join(runsRoot, name)));
    if (!hasUnreadableChild) {
      const entries: LiveRunCatalogEntry[] = [];
      for (const name of names) {
        const e = inspectRunDirDirectly(join(runsRoot, name));
        if (e) entries.push(e);
      }
      return { entries, usedSudoReader: false };
    }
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
    segmentFilesRead: Object.freeze([]),
    bundles: Object.freeze([]),
    bundlesByBlock: new Map(),
    unparentedFrames: Object.freeze([]),
    lifecycleByKey: new Map(),
    missingLifecycleKeys: Object.freeze([]),
    recordingGaps: Object.freeze([]),
    incompleteRanges: Object.freeze([]),
    hasIncompleteData: false,
    completenessStatus: "complete" as const,
    stats: Object.freeze({
      totalLines: 0,
      policyLines: 0,
      parsedFrames: 0,
      unparentedFrames: 0,
      lifecycleLines: 0,
      gapMarkerLines: 0,
      malformedLines: 0,
      truncatedTailLines: 0,
      duplicateFramesSkipped: 0,
      missingLifecycleFrames: 0,
      skippedOutOfFilter: 0,
      blocksCovered: 0,
      streamsCovered: Object.freeze([]),
    }),
  });
}

function finalizeLoadedStateStreamFrames(
  parsed: ParsedRecordedLiveStateStreamFrames,
  meta: {
    readonly sourceRunId: string | null;
    readonly sourcePath: string;
    readonly fallbackSegments?: readonly string[];
  },
): LoadedLiveRunStateStreamFrames {
  return Object.freeze({
    available: true,
    sourceRunId: meta.sourceRunId,
    sourcePath: meta.sourcePath,
    truncated: parsed.truncated,
    segmentFilesRead: parsed.segmentFilesRead ?? meta.fallbackSegments ?? Object.freeze([meta.sourcePath]),
    bundles: parsed.bundles,
    bundlesByBlock: parsed.bundlesByBlock,
    unparentedFrames: parsed.unparentedFrames,
    lifecycleByKey: parsed.lifecycleByKey,
    missingLifecycleKeys: parsed.missingLifecycleKeys,
    ...(parsed.closeMarker ? { closeMarker: parsed.closeMarker } : {}),
    recordingGaps: parsed.recordingGaps,
    incompleteRanges: parsed.incompleteRanges,
    hasIncompleteData: parsed.hasIncompleteData,
    completenessStatus: parsed.completenessStatus,
    stats: parsed.stats,
  });
}

/**
 * Read recorded `state-stream-frames.jsonl` (and all rotated sibling segments `.0001.jsonl`, ...)
 * directly from an explicit base file path via chunked streaming so runs > 100 MiB and single
 * lines > 256 KiB parse cleanly to the final record.
 */
export function readStateStreamReplayBundlesFromFile(
  filePath: string,
  opts?: {
    readonly targetBlocks?: ReadonlySet<number>;
    readonly fromBlock?: number;
    readonly toBlock?: number;
    readonly maxBytes?: number;
    readonly requireCloseMarker?: boolean;
    readonly requireLifecycleCoverage?: boolean;
  },
): LoadedLiveRunStateStreamFrames {
  const resolved = resolve(filePath);
  const segments = listStateStreamFrameSegmentFiles(resolved);
  if (segments.length === 0) return emptyLoadedStateStreamFrames(null, resolved);
  const parsed = parseRecordedLiveStateStreamFramesFiles(resolved, {
    targetBlocks: opts?.targetBlocks,
    fromBlock: opts?.fromBlock,
    toBlock: opts?.toBlock,
    ...(opts?.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
    ...(opts?.requireCloseMarker !== undefined ? { requireCloseMarker: opts.requireCloseMarker } : {}),
    ...(opts?.requireLifecycleCoverage !== undefined
      ? { requireLifecycleCoverage: opts.requireLifecycleCoverage }
      : {}),
  });
  return finalizeLoadedStateStreamFrames(parsed, {
    sourceRunId: null,
    sourcePath: resolved,
    fallbackSegments: segments,
  });
}

export interface SudoStateStreamSegmentMeta {
  readonly index: number;
  readonly name: string;
  readonly path: string;
  readonly size: number;
}

/**
 * P0-11: Streaming multi-segment reader over child process stdout (`spawn`), eliminating the
 * 64 MiB `execFileSync` `maxBuffer` ceiling for >100 MiB sudo live-run recordings while keeping
 * exact segment continuity, `recorder_close` verification, and fail-closed non-zero exit checks.
 */
export async function streamStateStreamSegmentsViaSpawnAsync(input: {
  readonly segments: readonly SudoStateStreamSegmentMeta[];
  readonly sourceRunId: string | null;
  readonly sourcePath: string;
  readonly targetBlocks?: ReadonlySet<number>;
  readonly fromBlock?: number;
  readonly toBlock?: number;
  readonly maxBytes?: number;
  readonly requireCloseMarker?: boolean;
  readonly requireLifecycleCoverage?: boolean;
  readonly spawnSegmentProcess?: (seg: SudoStateStreamSegmentMeta) => ChildProcess;
}): Promise<LoadedLiveRunStateStreamFrames> {
  if (input.segments.length === 0) {
    return emptyLoadedStateStreamFrames(input.sourceRunId, input.sourcePath);
  }
  const parser = new StateStreamFramesStreamParser({
    targetBlocks: input.targetBlocks,
    fromBlock: input.fromBlock,
    toBlock: input.toBlock,
    ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
    ...(input.requireCloseMarker !== undefined ? { requireCloseMarker: input.requireCloseMarker } : {}),
    ...(input.requireLifecycleCoverage !== undefined
      ? { requireLifecycleCoverage: input.requireLifecycleCoverage }
      : {}),
  });
  parser.checkSegmentContinuity(input.segments);

  let remainingBytes =
    input.maxBytes !== undefined && Number.isFinite(input.maxBytes) && input.maxBytes > 0
      ? input.maxBytes
      : Number.POSITIVE_INFINITY;
  const spawnProc =
    input.spawnSegmentProcess ??
    ((seg: SudoStateStreamSegmentMeta) =>
      spawn("sudo", ["-n", "cat", seg.path], {
        stdio: ["ignore", "pipe", "pipe"],
      }));

  for (const seg of input.segments) {
    parser.beginSegment({ segmentPath: seg.path, segmentIndex: seg.index });
    let segTruncated = false;
    await new Promise<void>((resolveSeg, rejectSeg) => {
      const child = spawnProc(seg);
      let stderrText = "";
      let settled = false;
      const done = (err?: Error): void => {
        if (settled) return;
        settled = true;
        if (err) rejectSeg(err);
        else resolveSeg();
      };
      child.stdout?.on("data", (chunk: Buffer | string) => {
        if (segTruncated) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
        const res = parser.feedBufferChunk(buf, remainingBytes);
        if (Number.isFinite(remainingBytes)) {
          remainingBytes = Math.max(0, remainingBytes - res.bytesConsumed);
        }
        if (res.truncated) {
          segTruncated = true;
          try {
            child.kill("SIGTERM");
          } catch {
            // ignore kill race
          }
        }
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        if (stderrText.length < 4096) {
          stderrText += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
        }
      });
      child.on("error", (err) => {
        done(new Error(`failed streaming segment ${seg.path}: ${err.message}`));
      });
      child.on("close", (code, signal) => {
        if (segTruncated) {
          done();
          return;
        }
        if (code !== 0 || signal !== null) {
          done(
            new Error(
              `segment stream exited non-zero for ${seg.path} (code=${code ?? "null"} signal=${signal ?? "null"}): ${stderrText.trim()}`,
            ),
          );
          return;
        }
        done();
      });
    });
    parser.endSegment(segTruncated);
    if (segTruncated) break;
  }

  return finalizeLoadedStateStreamFrames(parser.finalize(), {
    sourceRunId: input.sourceRunId,
    sourcePath: input.sourcePath,
    fallbackSegments: input.segments.map((s) => s.path),
  });
}

/**
 * Async streaming variant of `readStateStreamReplayBundlesForRun` using `spawn("sudo", ["-n", "cat", segPath])`
 * on sudo-gated run directories so >100 MiB multi-segment live runs stream cleanly with bounded RAM.
 */
export async function readStateStreamReplayBundlesForRunAsync(
  runInfo: ResolvedLiveRunInfo,
  opts?: {
    readonly targetBlocks?: ReadonlySet<number>;
    readonly fromBlock?: number;
    readonly toBlock?: number;
    readonly maxBytes?: number;
    readonly requireCloseMarker?: boolean;
    readonly requireLifecycleCoverage?: boolean;
    readonly listSudoSegments?: () => readonly SudoStateStreamSegmentMeta[];
    readonly spawnSegmentProcess?: (seg: SudoStateStreamSegmentMeta) => ChildProcess;
  },
): Promise<LoadedLiveRunStateStreamFrames> {
  const fullPath = join(runInfo.runDir, LIVE_RUN_STATE_STREAM_FRAMES_FILE);
  if (!runInfo.usedSudoReader && !opts?.spawnSegmentProcess && isReadableDirectly(runInfo.runDir)) {
    const loaded = readStateStreamReplayBundlesFromFile(fullPath, opts);
    if (!loaded.available) return emptyLoadedStateStreamFrames(runInfo.runId, fullPath);
    return Object.freeze({
      ...loaded,
      sourceRunId: runInfo.runId,
    });
  }

  const segments: readonly SudoStateStreamSegmentMeta[] = opts?.listSudoSegments
    ? opts.listSudoSegments()
    : (() => {
        const listed = runScopedSudoPythonJson<{
          readonly available: boolean;
          readonly segments?: readonly SudoStateStreamSegmentMeta[];
        }>(SUDO_LIST_STATE_STREAM_SEGMENTS_SCRIPT, [
          runInfo.runDir,
          LIVE_RUN_STATE_STREAM_FRAMES_FILE,
        ]);
        return listed.available && Array.isArray(listed.segments) ? listed.segments : [];
      })();
  if (segments.length === 0) {
    return emptyLoadedStateStreamFrames(runInfo.runId, fullPath);
  }
  return streamStateStreamSegmentsViaSpawnAsync({
    segments,
    sourceRunId: runInfo.runId,
    sourcePath: fullPath,
    targetBlocks: opts?.targetBlocks,
    fromBlock: opts?.fromBlock,
    toBlock: opts?.toBlock,
    maxBytes: opts?.maxBytes,
    requireCloseMarker: opts?.requireCloseMarker,
    requireLifecycleCoverage: opts?.requireLifecycleCoverage,
    spawnSegmentProcess: opts?.spawnSegmentProcess,
  });
}

/**
 * Read recorded `state-stream-frames.jsonl` + all rotated segments for a live run (direct fs or
 * chunked streaming sudo with NO 64 MiB single-buffer ceiling) and parse into single-block
 * `HistoricalStateStreamReplayBundle` objects.
 * Returns `available: false` cleanly for historical runs recorded before frame logging existed.
 */
export function readStateStreamReplayBundlesForRun(
  runInfo: ResolvedLiveRunInfo,
  opts?: {
    readonly targetBlocks?: ReadonlySet<number>;
    readonly fromBlock?: number;
    readonly toBlock?: number;
    readonly maxBytes?: number;
    readonly requireCloseMarker?: boolean;
    readonly requireLifecycleCoverage?: boolean;
  },
): LoadedLiveRunStateStreamFrames {
  const fullPath = join(runInfo.runDir, LIVE_RUN_STATE_STREAM_FRAMES_FILE);
  if (!runInfo.usedSudoReader && isReadableDirectly(runInfo.runDir)) {
    const loaded = readStateStreamReplayBundlesFromFile(fullPath, opts);
    if (!loaded.available) return emptyLoadedStateStreamFrames(runInfo.runId, fullPath);
    return Object.freeze({
      ...loaded,
      sourceRunId: runInfo.runId,
    });
  }

  // P0-11: List rotated segments via tiny JSON call, then stream each segment in bounded 8 MiB
  // binary chunks straight into StateStreamFramesStreamParser (zero 64 MiB maxBuffer ceiling!).
  const listed = runScopedSudoPythonJson<{
    readonly available: boolean;
    readonly segments?: readonly SudoStateStreamSegmentMeta[];
  }>(SUDO_LIST_STATE_STREAM_SEGMENTS_SCRIPT, [
    runInfo.runDir,
    LIVE_RUN_STATE_STREAM_FRAMES_FILE,
  ]);
  const segments = listed.available && Array.isArray(listed.segments) ? listed.segments : [];
  if (segments.length === 0) {
    return emptyLoadedStateStreamFrames(runInfo.runId, fullPath);
  }

  const parser = new StateStreamFramesStreamParser({
    targetBlocks: opts?.targetBlocks,
    fromBlock: opts?.fromBlock,
    toBlock: opts?.toBlock,
    ...(opts?.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
    ...(opts?.requireCloseMarker !== undefined ? { requireCloseMarker: opts.requireCloseMarker } : {}),
    ...(opts?.requireLifecycleCoverage !== undefined
      ? { requireLifecycleCoverage: opts.requireLifecycleCoverage }
      : {}),
  });
  parser.checkSegmentContinuity(segments);

  let remainingBytes =
    opts?.maxBytes !== undefined && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? opts.maxBytes
      : Number.POSITIVE_INFINITY;
  for (const seg of segments) {
    parser.beginSegment({ segmentPath: seg.path, segmentIndex: seg.index });
    let offset = 0;
    let segTruncated = false;
    while (offset < seg.size || (seg.size === 0 && offset === 0)) {
      if (Number.isFinite(remainingBytes) && remainingBytes <= 0) {
        if (offset < seg.size) segTruncated = true;
        break;
      }
      const chunkLen = Number.isFinite(remainingBytes)
        ? Math.min(SUDO_STATE_STREAM_CHUNK_BYTES, Math.max(1, Math.floor(remainingBytes)))
        : SUDO_STATE_STREAM_CHUNK_BYTES;
      const chunkBuf = execFileSync(
        "sudo",
        [
          "-n",
          "python3",
          "-c",
          SUDO_READ_STATE_STREAM_SEGMENT_CHUNK_SCRIPT,
          runInfo.runDir,
          seg.name,
          String(offset),
          String(chunkLen),
        ],
        {
          maxBuffer: SUDO_STATE_STREAM_CHUNK_BYTES * 2,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      if (chunkBuf.length === 0) break;
      offset += chunkBuf.length;
      const res = parser.feedBufferChunk(chunkBuf, remainingBytes);
      if (Number.isFinite(remainingBytes)) {
        remainingBytes = Math.max(0, remainingBytes - res.bytesConsumed);
        if (res.truncated || (remainingBytes <= 0 && offset < seg.size)) {
          segTruncated = true;
          break;
        }
      }
      if (chunkBuf.length < chunkLen) break;
    }
    parser.endSegment(segTruncated);
    if (segTruncated) break;
  }

  return finalizeLoadedStateStreamFrames(parser.finalize(), {
    sourceRunId: runInfo.runId,
    sourcePath: fullPath,
    fallbackSegments: segments.map((s) => s.path),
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
  let unparentedFramesCount = 0;
  let lifecycleLines = 0;
  let gapMarkerLines = 0;
  let malformedLines = 0;
  let truncatedTailLines = 0;
  let duplicateFramesSkipped = 0;
  let missingLifecycleFrames = 0;
  let skippedOutOfFilter = 0;
  const streamsSet = new Set<string>();
  const allUnparented: RecordedUnparentedFrame[] = [];
  const allMissingLifecycleKeys: string[] = [];
  const allGaps: StateStreamRecordingGapRecord[] = [];
  const allSegments: string[] = [];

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
      unparentedFramesCount += res.stats.unparentedFrames;
      lifecycleLines += res.stats.lifecycleLines;
      gapMarkerLines += res.stats.gapMarkerLines;
      malformedLines += res.stats.malformedLines;
      truncatedTailLines += res.stats.truncatedTailLines;
      duplicateFramesSkipped += res.stats.duplicateFramesSkipped;
      missingLifecycleFrames += res.stats.missingLifecycleFrames;
      skippedOutOfFilter += res.stats.skippedOutOfFilter;
      for (const s of res.stats.streamsCovered) streamsSet.add(s);
      if (res.segmentFilesRead) allSegments.push(...res.segmentFilesRead);
      if (res.unparentedFrames) allUnparented.push(...res.unparentedFrames);
      if (res.missingLifecycleKeys) allMissingLifecycleKeys.push(...res.missingLifecycleKeys);
      if (res.recordingGaps) allGaps.push(...res.recordingGaps);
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
    } catch (err) {
      allGaps.push(
        Object.freeze({
          reason: "write_error",
          runId: entry.runId,
          segmentPath: join(entry.runDir, LIVE_RUN_STATE_STREAM_FRAMES_FILE),
          lostCount: 1,
          timestampMs: Date.now(),
          errorMessage: `failed reading state-stream frames for run ${entry.runId}: ${err instanceof Error ? err.message : String(err)}`,
        }),
      );
    }
  }

  const mergedBundles: HistoricalStateStreamReplayBundle[] = [];
  for (const blk of [...mergedByBlock.keys()].sort((a, b) => a - b)) {
    mergedBundles.push(...mergedByBlock.get(blk)!);
  }
  const frozenGaps = Object.freeze(allGaps);
  const hasIncompleteData = anyTruncated || frozenGaps.length > 0;
  return Object.freeze({
    available: anyAvailable,
    sourceRunId: matchedRunIds.length > 0 ? matchedRunIds.join(",") : null,
    sourcePath: matchedPaths.length > 0 ? matchedPaths.join(",") : null,
    truncated: anyTruncated,
    segmentFilesRead: Object.freeze(allSegments),
    bundles: Object.freeze(mergedBundles),
    bundlesByBlock: mergedByBlock,
    unparentedFrames: Object.freeze(allUnparented),
    missingLifecycleKeys: Object.freeze(allMissingLifecycleKeys),
    recordingGaps: frozenGaps,
    incompleteRanges: frozenGaps,
    hasIncompleteData,
    completenessStatus: hasIncompleteData ? "incomplete_unknown" : "complete",
    stats: Object.freeze({
      totalLines,
      policyLines,
      parsedFrames,
      unparentedFrames: unparentedFramesCount,
      lifecycleLines,
      gapMarkerLines,
      malformedLines,
      truncatedTailLines,
      duplicateFramesSkipped,
      missingLifecycleFrames,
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
  readonly runInfo?: Pick<ResolvedLiveRunInfo, "runDir" | "usedSudoReader" | "hasLocalOrderflowJournal">;
  readonly orderflowJournalDir?: string;
  readonly journalDirOptions?: ResolveOrderflowJournalDirOptions;
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly expectedBlockHashByBlock?: ReadonlyMap<number, string>;
  readonly expectedRunId?: string | null;
  readonly requireBlockSeal?: boolean;
  /** Optional test hook overriding segment reader (e.g. to verify resolved journalDir under sudo). */
  readonly readSegments?: typeof readOrderflowSegmentsInRangeWithIntegrity;
}): IndexedOrderflowWindow | null {
  if (!Number.isSafeInteger(input.fromBlock) || !Number.isSafeInteger(input.toBlock) || input.toBlock < input.fromBlock) {
    return null;
  }
  const journalDir = input.runInfo
    ? resolveOrderflowJournalDirForRun(input.runInfo.runDir, input.orderflowJournalDir, {
        usedSudoReader: input.runInfo.usedSudoReader,
        ...(input.runInfo.hasLocalOrderflowJournal !== undefined
          ? { hasLocalOrderflowJournal: input.runInfo.hasLocalOrderflowJournal }
          : {}),
        ...input.journalDirOptions,
      })
    : resolve(input.orderflowJournalDir ?? DEFAULT_MANUAL_LIVE_ORDERFLOW_JOURNAL_DIR);
  const readSegs = input.readSegments ?? readOrderflowSegmentsInRangeWithIntegrity;
  try {
    const { records, integrity } = readSegs(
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

function percentileMs(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return Number(sorted[idx]!.toFixed(2));
}

export interface ReadLiveRunFlightRecorderOptions {
  readonly isDirReadableDirectly?: (dir: string) => boolean;
  readonly sudoReader?: (runDir: string) => {
    readonly dbPath: string | null;
    readonly rows: Array<Record<string, unknown>>;
  } | null;
}

function readFlightRecorderRowsViaSudo(runDir: string): {
  readonly dbPath: string | null;
  readonly rows: Array<Record<string, unknown>>;
} | null {
  let inspected: {
    readonly mode: "sqlite" | "segments" | "absent";
    readonly dbRel?: string;
    readonly dbPath?: string;
    readonly segments?: ReadonlyArray<{ readonly name: string; readonly size: number }>;
  };
  try {
    inspected = runScopedSudoPythonJson(SUDO_FLIGHT_RECORDER_INSPECT_SCRIPT, [runDir]);
  } catch {
    return null;
  }
  if (!inspected || inspected.mode === "absent") return null;

  if (inspected.mode === "sqlite" && inspected.dbRel) {
    try {
      const ndjson = execFileSync(
        "sudo",
        ["-n", "python3", "-c", SUDO_FLIGHT_RECORDER_READ_SQLITE_SCRIPT, runDir, inspected.dbRel],
        {
          encoding: "utf8",
          maxBuffer: 128 * 1024 * 1024,
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      const rows: Array<Record<string, unknown>> = [];
      for (const rawLine of ndjson.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            rows.push(parsed as Record<string, unknown>);
          }
        } catch {
          // ignore malformed row
        }
      }
      return { dbPath: inspected.dbPath ?? join(runDir, inspected.dbRel), rows };
    } catch {
      return null;
    }
  }

  if (inspected.mode === "segments" && Array.isArray(inspected.segments) && inspected.segments.length > 0) {
    // Strictly read-only on `runDir`: stream `.frbin(.zst)` segments into a private 0700 temp
    // directory, materialize index.sqlite locally, read rows, and clean up immediately.
    const tmpDir = mkdtempSync(join(tmpdir(), "fr-sudo-ro-"));
    try {
      for (const seg of inspected.segments) {
        if (!/^traces-\d+\.frbin(?:\.zst)?$/.test(seg.name)) continue;
        const destPath = join(tmpDir, seg.name);
        const chunks: Buffer[] = [];
        let offset = 0;
        while (offset < seg.size || (seg.size === 0 && offset === 0)) {
          const chunkBuf = execFileSync(
            "sudo",
            [
              "-n",
              "python3",
              "-c",
              SUDO_FLIGHT_RECORDER_READ_SEGMENT_CHUNK_SCRIPT,
              runDir,
              seg.name,
              String(offset),
              String(SUDO_STATE_STREAM_CHUNK_BYTES),
            ],
            {
              maxBuffer: SUDO_STATE_STREAM_CHUNK_BYTES * 2,
              stdio: ["ignore", "pipe", "ignore"],
            },
          );
          if (chunkBuf.length === 0) break;
          chunks.push(chunkBuf);
          offset += chunkBuf.length;
          if (chunkBuf.length < SUDO_STATE_STREAM_CHUNK_BYTES) break;
        }
        writeFileSync(destPath, Buffer.concat(chunks), { mode: 0o600 });
      }
      const summary = buildFlightRecorderSqliteIndex(tmpDir);
      const db = openNodeSqliteDatabase(summary.dbPath, { readOnly: true });
      try {
        const rows = db
          .prepare(
            `SELECT trace_id, timestamp_ns, elapsed_us, target_block, stage_id, stage_name,
                    source_name, stall_code, stall_name, is_terminal, victim_key,
                    victim_tx_hash, stream_name, stream_seq, outcome, gross_wei, net_wei, payload_json
             FROM trace_events
             ORDER BY trace_id ASC, id ASC`,
          )
          .all();
        return { dbPath: inspected.dbPath ?? join(runDir, "flight-recorder", "index.sqlite"), rows };
      } finally {
        db.close();
      }
    } catch {
      return null;
    } finally {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  }
  return null;
}

function resolveFlightRecorderSqlitePath(
  runDir: string,
  checkReadable: (p: string) => boolean = isReadableDirectly,
): string | null {
  const nestedDir = join(runDir, "flight-recorder");
  const nestedDb = join(nestedDir, "index.sqlite");
  const flatDb = join(runDir, "flight-recorder.sqlite");

  if (existsSync(nestedDir) && checkReadable(nestedDir)) {
    const segs = listFlightRecorderSegmentFiles(nestedDir);
    if (segs.length > 0) {
      let needsBuild = !existsSync(nestedDb);
      if (!needsBuild) {
        try {
          const dbMtime = statSync(nestedDb).mtimeMs;
          for (const seg of segs) {
            if (statSync(join(nestedDir, seg)).mtimeMs > dbMtime) {
              needsBuild = true;
              break;
            }
          }
        } catch {
          needsBuild = true;
        }
      }
      if (needsBuild) {
        try {
          buildFlightRecorderSqliteIndex(nestedDir);
        } catch {
          // If read-only dir prevents writing index.sqlite, fall back if existing db exists
        }
      }
    }
    if (existsSync(nestedDb) && checkReadable(nestedDb)) return nestedDb;
  }
  if (existsSync(flatDb) && checkReadable(flatDb)) return flatDb;
  return null;
}

/**
 * Reads structured Flight Recorder traces from `<runDir>/flight-recorder/index.sqlite`
 * (auto-indexing `.frbin(.zst)` segments when needed) or `<runDir>/flight-recorder.sqlite`,
 * with a strictly read-only `sudo -n` fallback for `0700` root-owned live run directories (P0-D4).
 * Returns `available: false` cleanly for historical runs recorded before Flight Recorder existed.
 */
export function readLiveRunFlightRecorder(
  runDir: string,
  options?: ReadLiveRunFlightRecorderOptions,
): LoadedLiveRunFlightRecorder {
  const empty = (): LoadedLiveRunFlightRecorder =>
    Object.freeze({
      available: false,
      sourceMode: "absent" as const,
      dbPath: null,
      traces: Object.freeze([]),
      byVictimTxHash: new Map(),
      byVictimKeyPrefix: new Map(),
      byTargetBlock: new Map(),
      preQueueDropsBySource: new Map(),
      stateStreamPricedAddressesByBlock: new Map(),
    });
  const resolvedDir = resolve(runDir);
  const checkReadable = options?.isDirReadableDirectly ?? isReadableDirectly;
  const dirDirectlyReadable = existsSync(resolvedDir) && checkReadable(resolvedDir);
  let dbPath: string | null = dirDirectlyReadable
    ? resolveFlightRecorderSqlitePath(resolvedDir, checkReadable)
    : null;
  let rows: Array<Record<string, unknown>> = [];

  if (dbPath) {
    const db = openNodeSqliteDatabase(dbPath, { readOnly: true });
    try {
      rows = db
        .prepare(
          `SELECT trace_id, timestamp_ns, elapsed_us, target_block, stage_id, stage_name,
                  source_name, stall_code, stall_name, is_terminal, victim_key,
                  victim_tx_hash, stream_name, stream_seq, outcome, gross_wei, net_wei, payload_json
           FROM trace_events
           ORDER BY trace_id ASC, id ASC`,
        )
        .all();
    } catch {
      return empty();
    } finally {
      db.close();
    }
  } else {
    const nestedDir = join(resolvedDir, "flight-recorder");
    const needsSudoFallback =
      !dirDirectlyReadable ||
      (existsSync(nestedDir) && !checkReadable(nestedDir));
    if (!needsSudoFallback) return empty();
    const sudoResult = options?.sudoReader
      ? options.sudoReader(resolvedDir)
      : readFlightRecorderRowsViaSudo(resolvedDir);
    if (!sudoResult || !sudoResult.dbPath) return empty();
    dbPath = sudoResult.dbPath;
    rows = sudoResult.rows;
  }

  const byTraceId = new Map<number, Array<Record<string, unknown>>>();
  for (const row of rows) {
    const tid = Number(row.trace_id ?? 0);
    let bucket = byTraceId.get(tid);
    if (!bucket) {
      bucket = [];
      byTraceId.set(tid, bucket);
    }
    bucket.push(row);
  }

  const traces: FlightRecorderRunTrace[] = [];
  const byVictimTxHash = new Map<string, FlightRecorderRunTrace>();
  const byVictimKeyPrefix = new Map<string, FlightRecorderRunTrace>();
  const byTargetBlock = new Map<number, FlightRecorderRunTrace[]>();
  const preQueueDropsBySource = new Map<string, number>();
  const stateStreamPricedAddressesByBlock = new Map<number, Set<string>>();
  const recordFrPriced = (blkNum: number, addrs: Iterable<string>): void => {
    if (blkNum <= 0) return;
    let set = stateStreamPricedAddressesByBlock.get(blkNum);
    if (!set) {
      set = new Set<string>();
      stateStreamPricedAddressesByBlock.set(blkNum, set);
    }
    for (const a of addrs) {
      if (typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a)) {
        set.add(a.toLowerCase());
      }
    }
  };

  for (const [traceId, grp] of byTraceId.entries()) {
    const waterfall: FlightRecorderStageEvent[] = [];
    let bestPayload: Record<string, unknown> | undefined;
    let victimTxHash: string | undefined;
    let streamName: string | undefined;
    let streamSeq: number | undefined;
    let source = "unknown";
    let targetBlock = 0;
    let submitted = false;
    let terminalStageId = 0;
    let terminalStage = STAGE_NAME_BY_ID[0] ?? "S0_INGRESS";
    let stallCode = 0;
    let stallName = STALL_NAME_BY_CODE[0] ?? "OK";
    let totalUs = 0;
    let receivedAtMs: number | undefined;
    let outcome = "";
    let grossProfitWei: string | undefined;
    let coinbaseBidWei: string | undefined;
    let netProfitWei: string | undefined;
    let gasUsed: string | undefined;
    let edgeIds: readonly string[] | undefined;
    let uncoveredAddresses: readonly string[] | undefined;
    let parentBlockHash: string | undefined;
    let anchors: Record<string, unknown> | undefined;
    let timingsMs: Record<string, number> = {};
    let victimKey = "";

    for (const row of grp) {
      const stageId = Number(row.stage_id ?? 0);
      const stName = typeof row.stage_name === "string" ? row.stage_name : (STAGE_NAME_BY_ID[stageId] ?? `S${stageId}`);
      const sc = Number(row.stall_code ?? 0);
      const scName = typeof row.stall_name === "string" ? row.stall_name : (STALL_NAME_BY_CODE[sc] ?? `STALL_${sc}`);
      const elapsedUs = Number(row.elapsed_us ?? 0);
      const tsNsStr = typeof row.timestamp_ns === "string" ? row.timestamp_ns : "0";
      let tsMs = 0;
      try {
        tsMs = Number(BigInt(tsNsStr) / 1_000_000n);
      } catch {
        tsMs = 0;
      }
      if (receivedAtMs === undefined && tsMs > 0) receivedAtMs = tsMs;
      if (typeof row.source_name === "string" && row.source_name) source = row.source_name;
      const tb = Number(row.target_block ?? 0);
      if (tb > 0) targetBlock = tb;
      if (typeof row.victim_key === "string" && row.victim_key) victimKey = row.victim_key;
      if (typeof row.victim_tx_hash === "string" && row.victim_tx_hash) victimTxHash = row.victim_tx_hash.toLowerCase();
      if (typeof row.stream_name === "string" && row.stream_name) streamName = row.stream_name;
      if (typeof row.stream_seq === "number" && Number.isFinite(row.stream_seq)) streamSeq = row.stream_seq;
      if (typeof row.outcome === "string" && row.outcome) outcome = row.outcome;
      if (typeof row.gross_wei === "string" && row.gross_wei) grossProfitWei = row.gross_wei;
      if (typeof row.net_wei === "string" && row.net_wei) netProfitWei = row.net_wei;

      let parsedPayload: Record<string, unknown> = {};
      if (typeof row.payload_json === "string" && row.payload_json.length > 0) {
        try {
          const obj = JSON.parse(row.payload_json);
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            parsedPayload = obj as Record<string, unknown>;
            bestPayload = bestPayload ? { ...bestPayload, ...parsedPayload } : parsedPayload;
            const rowTargetBlock = tb > 0 ? tb : targetBlock;
            if (rowTargetBlock > 0) {
              if (Array.isArray(parsedPayload.pricedAddresses)) {
                recordFrPriced(rowTargetBlock, parsedPayload.pricedAddresses as string[]);
              }
              const frDiffObj =
                parsedPayload.mergedStateDiff &&
                typeof parsedPayload.mergedStateDiff === "object" &&
                !Array.isArray(parsedPayload.mergedStateDiff)
                  ? (parsedPayload.mergedStateDiff as Record<string, unknown>)
                  : parsedPayload.stateDiff &&
                      typeof parsedPayload.stateDiff === "object" &&
                      !Array.isArray(parsedPayload.stateDiff)
                    ? (parsedPayload.stateDiff as Record<string, unknown>)
                    : null;
              if (frDiffObj) {
                recordFrPriced(rowTargetBlock, Object.keys(frDiffObj));
              }
            }
          }
        } catch {
          // ignore malformed payload
        }
      }
      if (sc === STALL_CODE.SUBMITTED_TO_BUILDER || sc === STALL_CODE.WON_INCLUDED_ONCHAIN) {
        submitted = true;
      }
      if (stageId >= terminalStageId || Number(row.is_terminal ?? 0) === 1) {
        terminalStageId = stageId;
        terminalStage = stName;
        stallCode = sc;
        stallName = scName;
      }
      if (elapsedUs > totalUs) totalUs = elapsedUs;

      waterfall.push(
        Object.freeze({
          stageId,
          stageName: stName,
          stallCode: sc,
          stallName: scName,
          elapsedUs,
          timestampMs: tsMs,
          detail: parsedPayload,
        }),
      );
    }

    if (bestPayload) {
      if (!victimTxHash && typeof bestPayload.victimTxHash === "string") {
        victimTxHash = bestPayload.victimTxHash.toLowerCase();
      }
      if (!streamName && typeof bestPayload.streamName === "string") {
        streamName = bestPayload.streamName;
      }
      if (streamSeq === undefined && typeof bestPayload.seq === "number") {
        streamSeq = bestPayload.seq;
      }
      if (bestPayload.timingsMs && typeof bestPayload.timingsMs === "object" && !Array.isArray(bestPayload.timingsMs)) {
        const tm: Record<string, number> = {};
        for (const [k, v] of Object.entries(bestPayload.timingsMs as Record<string, unknown>)) {
          if (typeof v === "number" && Number.isFinite(v)) tm[k] = v;
        }
        timingsMs = tm;
      }
      const wave = bestPayload.winningWave as Record<string, unknown> | undefined;
      if (wave && typeof wave === "object") {
        if (typeof wave.grossProfitWei === "string") grossProfitWei = wave.grossProfitWei;
        if (typeof wave.coinbaseBidWei === "string") coinbaseBidWei = wave.coinbaseBidWei;
        if (typeof wave.expectedNetProfitWei === "string") netProfitWei = wave.expectedNetProfitWei;
        if (typeof wave.gasUsed === "string") gasUsed = wave.gasUsed;
        if (Array.isArray(wave.edgeIds)) {
          edgeIds = wave.edgeIds.filter((x): x is string => typeof x === "string");
        }
      }
      const impact = bestPayload.impact as Record<string, unknown> | undefined;
      if (impact && Array.isArray(impact.uncoveredAddresses)) {
        uncoveredAddresses = impact.uncoveredAddresses.filter((x): x is string => typeof x === "string");
      }
      if (bestPayload.anchors && typeof bestPayload.anchors === "object" && !Array.isArray(bestPayload.anchors)) {
        anchors = bestPayload.anchors as Record<string, unknown>;
        if (typeof anchors.parentBlockHash === "string") {
          parentBlockHash = anchors.parentBlockHash.toLowerCase();
        }
      }
    }

    const isStateStream =
      Boolean(streamName) ||
      source === "bombora" ||
      source === "titan-eu" ||
      source === "state-stream";
    if (!victimTxHash && !isStateStream && /^0x[0-9a-fA-F]{64}$/.test(victimKey)) {
      victimTxHash = victimKey.toLowerCase();
    }
    const victimKeyPrefix: string | undefined = !isStateStream
      ? victimTxHash
        ? victimTxHash.slice(0, 42)
        : /^0x[0-9a-fA-F]{40,64}$/.test(victimKey)
          ? victimKey.slice(0, 42).toLowerCase()
          : undefined
      : undefined;

    if (
      !isStateStream &&
      (stallCode === STALL_CODE.DROP_NO_HEAD ||
        stallCode === STALL_CODE.DROP_QUEUE_FULL ||
        stallCode === STALL_CODE.DROP_STALE_TARGET_BLOCK ||
        stallCode === STALL_CODE.DROP_PRE_EVAL_EXPIRED)
    ) {
      preQueueDropsBySource.set(source, (preQueueDropsBySource.get(source) ?? 0) + 1);
    }

    const traceKey = isStateStream
      ? `${streamName ?? source}:${streamSeq ?? traceId}`
      : (victimTxHash ?? victimKey ?? `trace:${traceId}`);
    const totalMs =
      typeof timingsMs.total === "number" && Number.isFinite(timingsMs.total)
        ? timingsMs.total
        : Number((totalUs / 1000).toFixed(3));

    const trace: FlightRecorderRunTrace = Object.freeze({
      traceId,
      traceKey,
      kind: isStateStream ? "state_stream" : "victim_tx",
      source,
      ...(victimTxHash ? { victimTxHash } : {}),
      ...(victimKeyPrefix ? { victimKeyPrefix } : {}),
      ...(streamName ? { streamName } : {}),
      ...(streamSeq !== undefined ? { streamSeq } : {}),
      targetBlock,
      ...(parentBlockHash ? { parentBlockHash } : {}),
      outcome: outcome || stallName,
      terminalStage,
      terminalStageId,
      stallCode,
      stallName,
      totalMs,
      timingsMs,
      ...(receivedAtMs !== undefined ? { receivedAtMs } : {}),
      submitted,
      ...(grossProfitWei ? { grossProfitWei } : {}),
      ...(coinbaseBidWei ? { coinbaseBidWei } : {}),
      ...(netProfitWei ? { netProfitWei } : {}),
      ...(gasUsed ? { gasUsed } : {}),
      ...(edgeIds ? { edgeIds: Object.freeze([...edgeIds]) } : {}),
      ...(uncoveredAddresses ? { uncoveredAddresses: Object.freeze([...uncoveredAddresses]) } : {}),
      waterfall: Object.freeze(waterfall),
      ...(anchors ? { anchors } : {}),
      ...(bestPayload ? { rawPayload: bestPayload } : {}),
    });
    traces.push(trace);

    if (victimTxHash) {
      const prev = byVictimTxHash.get(victimTxHash);
      if (!prev || trace.submitted || trace.terminalStageId > prev.terminalStageId) {
        byVictimTxHash.set(victimTxHash, trace);
      }
    }
    if (victimKeyPrefix) {
      const prev = byVictimKeyPrefix.get(victimKeyPrefix);
      if (
        !prev ||
        trace.submitted ||
        (!prev.victimTxHash && Boolean(trace.victimTxHash)) ||
        trace.terminalStageId > prev.terminalStageId
      ) {
        byVictimKeyPrefix.set(victimKeyPrefix, trace);
      }
    }
    if (targetBlock > 0) {
      let blkList = byTargetBlock.get(targetBlock);
      if (!blkList) {
        blkList = [];
        byTargetBlock.set(targetBlock, blkList);
      }
      blkList.push(trace);
    }
  }

  return Object.freeze({
    available: true,
    sourceMode: "flight-recorder" as const,
    dbPath,
    traces: Object.freeze(traces),
    byVictimTxHash,
    byVictimKeyPrefix,
    byTargetBlock,
    preQueueDropsBySource,
    stateStreamPricedAddressesByBlock,
  });
}

/**
 * Aggregates Flight Recorder traces by source, terminal stage, stall code, and latency quantiles.
 */
export function summarizeFlightRecorderStalls(
  traces: readonly FlightRecorderRunTrace[],
): FlightRecorderStallSummary {
  const bySource: Record<string, number> = {};
  const byStage: Record<string, number> = {};
  const byStall: Record<string, number> = {};
  const ssLat: number[] = [];
  const brLat: number[] = [];
  let submittedCount = 0;
  let totalTraces = 0;

  for (const t of traces) {
    if (t.rawPayload?.event === "state_stream_priced_addresses") continue;
    totalTraces++;
    bySource[t.source] = (bySource[t.source] ?? 0) + 1;
    byStage[t.terminalStage] = (byStage[t.terminalStage] ?? 0) + 1;
    byStall[t.stallName] = (byStall[t.stallName] ?? 0) + 1;
    if (t.submitted) submittedCount++;
    if (t.totalMs > 0) {
      if (t.kind === "state_stream") ssLat.push(t.totalMs);
      else brLat.push(t.totalMs);
    }
  }

  return Object.freeze({
    totalTraces,
    submittedCount,
    bySource: Object.freeze(bySource),
    byStage: Object.freeze(byStage),
    byStall: Object.freeze(byStall),
    latencyMs: Object.freeze({
      stateStreamP50: percentileMs(ssLat, 0.5),
      stateStreamP90: percentileMs(ssLat, 0.9),
      backrunP50: percentileMs(brLat, 0.5),
      backrunP90: percentileMs(brLat, 0.9),
    }),
  });
}

export interface ResolveOrderflowJournalDirOptions {
  /** Whether the parent live run was inspected via the scoped sudo reader (e.g. `0700` dir). */
  readonly usedSudoReader?: boolean;
  /** Pre-computed existence of `<runDir>/orderflow-journal` from the matching privilege context. */
  readonly hasLocalOrderflowJournal?: boolean;
  /** Optional test hook overriding direct readability check. */
  readonly isDirReadableDirectly?: (dirPath: string) => boolean;
  /** Optional test hook overriding scoped sudo directory-existence probe. */
  readonly probeDirsViaSudo?: (dirs: readonly string[]) => Readonly<Record<string, boolean>>;
}

/**
 * Resolves the orderflow journal directory for a run, checking explicit override,
 * run-local `orderflow-journal/`, shared sibling `dirname(dirname(runDir))/orderflow-journal`,
 * and default manual-live journal directory.
 *
 * Critically, existence probing runs in the SAME privilege context as reading the run directory:
 * for `0700` live run directories accessed through the scoped sudo reader, unprivileged
 * `existsSync(runDir/orderflow-journal)` would falsely return `false` and silently fall back to
 * a legacy shared journal. Legacy shared fallback is allowed ONLY when the matching privilege
 * context confirms that `runDir/orderflow-journal` does not exist.
 */
export function resolveOrderflowJournalDirForRun(
  runDir: string,
  explicitDir?: string,
  options?: ResolveOrderflowJournalDirOptions,
): string {
  if (explicitDir) return resolve(explicitDir);
  const resolvedRunDir = resolve(runDir);
  const localDir = join(resolvedRunDir, "orderflow-journal");
  const sharedSibling = join(dirname(dirname(resolvedRunDir)), "orderflow-journal");

  if (options?.hasLocalOrderflowJournal === true) {
    return localDir;
  }

  const checkReadable = options?.isDirReadableDirectly ?? isReadableDirectly;
  const useSudoContext = options?.usedSudoReader === true || !checkReadable(resolvedRunDir);

  if (!useSudoContext) {
    if (isDirectoryDirectly(localDir)) return localDir;
    if (isDirectoryDirectly(sharedSibling)) return sharedSibling;
    return resolve(DEFAULT_MANUAL_LIVE_ORDERFLOW_JOURNAL_DIR);
  }

  const probeSudo =
    options?.probeDirsViaSudo ??
    ((dirs: readonly string[]) =>
      runScopedSudoPythonJson<Record<string, boolean>>(SUDO_PROBE_DIR_EXISTS_SCRIPT, dirs));

  if (options?.hasLocalOrderflowJournal === false) {
    if (checkReadable(sharedSibling)) {
      if (isDirectoryDirectly(sharedSibling)) return sharedSibling;
      return resolve(DEFAULT_MANUAL_LIVE_ORDERFLOW_JOURNAL_DIR);
    }
    const probedShared = probeSudo([sharedSibling]);
    if (probedShared[sharedSibling] === true) return sharedSibling;
    return resolve(DEFAULT_MANUAL_LIVE_ORDERFLOW_JOURNAL_DIR);
  }

  const probed = probeSudo([localDir, sharedSibling]);
  if (probed[localDir] === true) return localDir;
  if (probed[sharedSibling] === true) return sharedSibling;
  return resolve(DEFAULT_MANUAL_LIVE_ORDERFLOW_JOURNAL_DIR);
}

/**
 * Reads orderflow journal records for a live run window, strictly filtering
 * transaction observation events (`tx_admitted`, `tx_filtered_drop`) separately from
 * `head_observed` / `block_window_*` metadata records.
 */
export function readLiveRunOrderflowFunnelRecords(input: {
  readonly runInfo: ResolvedLiveRunInfo;
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly orderflowJournalDir?: string;
}): {
  readonly journalDir: string;
  readonly txRecords: readonly Extract<OrderflowJournalRecord, { readonly kind: "tx_admitted" | "tx_filtered_drop" }>[];
  readonly stateStreamAddressesByBlock: ReadonlyMap<number, ReadonlySet<string>>;
  readonly metadataRecordsFiltered: number;
  readonly totalRecordsRead: number;
} {
  const journalDir = resolveOrderflowJournalDirForRun(input.runInfo.runDir, input.orderflowJournalDir, {
    usedSudoReader: input.runInfo.usedSudoReader,
    ...(input.runInfo.hasLocalOrderflowJournal !== undefined
      ? { hasLocalOrderflowJournal: input.runInfo.hasLocalOrderflowJournal }
      : {}),
  });
  const { records } = readOrderflowSegmentsInRangeWithIntegrity(
    journalDir,
    Math.max(0, input.fromBlock - 2),
    input.toBlock,
  );
  const txRecords: Array<Extract<OrderflowJournalRecord, { readonly kind: "tx_admitted" | "tx_filtered_drop" }>> = [];
  const stateStreamAddressesByBlock = new Map<number, Set<string>>();
  let metadataRecordsFiltered = 0;

  for (const rec of records) {
    if (rec.kind === "state_stream_address_observed") {
      metadataRecordsFiltered++;
      if (
        (rec.role === "priced" || rec.role === "stateDiff") &&
        rec.targetBlock >= input.fromBlock &&
        rec.targetBlock <= input.toBlock + 1 &&
        typeof rec.address === "string" &&
        /^0x[0-9a-fA-F]{40}$/.test(rec.address)
      ) {
        let set = stateStreamAddressesByBlock.get(rec.targetBlock);
        if (!set) {
          set = new Set<string>();
          stateStreamAddressesByBlock.set(rec.targetBlock, set);
        }
        set.add(rec.address.toLowerCase());
      }
      continue;
    }
    if (rec.kind !== "tx_admitted" && rec.kind !== "tx_filtered_drop") {
      metadataRecordsFiltered++;
      continue;
    }
    const targetBlock = rec.headBlock + 1;
    if (targetBlock < input.fromBlock || targetBlock > input.toBlock + 1) continue;
    if (input.runInfo.startedAtMs !== null && rec.seenAtMs + 60_000 < input.runInfo.startedAtMs) continue;
    if (
      input.runInfo.endedAtMs !== null &&
      input.runInfo.permitStatus === "stopped" &&
      rec.seenAtMs > input.runInfo.endedAtMs + 60_000
    ) {
      continue;
    }
    txRecords.push(rec);
  }

  return Object.freeze({
    journalDir,
    txRecords: Object.freeze(txRecords),
    stateStreamAddressesByBlock,
    metadataRecordsFiltered,
    totalRecordsRead: records.length,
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
    input.victimMode === "bundled" ||
      input.victimMode === "seen" ||
      input.victimMode === "block-bribed-atomic",
    `Invalid --victim-mode: ${String(input.victimMode)} (expected bundled, seen, or block-bribed-atomic)`,
  );
  const runInfo = resolveLiveRunSelection({
    spec: input.spec,
    runsRoot: input.runsRoot,
  });

  const flightRecorder = readLiveRunFlightRecorder(runInfo.runDir);
  const shadowFiles = readShadowFilesForRun(runInfo);
  const shadowSources: ShadowSubmissionSourceInput[] = shadowFiles.map((sf) => ({
    label: sf.channel,
    content: sf.content,
  }));

  const bundledGroups = parseShadowSubmissionGroupsFromContents(shadowSources, {
    fromBlock: input.fromBlock,
    toBlock: input.toBlock,
    limit:
      (input.victimMode === "bundled" || input.victimMode === "block-bribed-atomic") && !flightRecorder.available
        ? input.limit
        : undefined,
  });

  // Merge FlightRecorder submitted victim traces when present (FlightRecorder preferred as single source of truth).
  const byBundledHash = new Map<string, ShadowSubmissionGroup>();
  for (const grp of bundledGroups) {
    byBundledHash.set(grp.victimTxHash.toLowerCase(), grp);
  }
  if (flightRecorder.available) {
    for (const trace of flightRecorder.traces) {
      if (trace.kind !== "victim_tx" || !trace.victimTxHash || !trace.submitted) continue;
      if (input.fromBlock !== undefined && trace.targetBlock < input.fromBlock) continue;
      if (input.toBlock !== undefined && trace.targetBlock > input.toBlock) continue;
      const hash = trace.victimTxHash.toLowerCase();
      if (byBundledHash.has(hash)) continue;
      byBundledHash.set(
        hash,
        Object.freeze({
          victimTxHash: hash,
          submissionCount: 1,
          modes: Object.freeze(["flight-recorder"]),
          waves: Object.freeze([1]),
          minTargetBlock: trace.targetBlock,
          maxTargetBlock: trace.targetBlock,
          bestBidTargetBlock: trace.targetBlock,
          bestBidWei: trace.coinbaseBidWei ?? "0",
          bestBidGrossWei: trace.grossProfitWei ?? "0",
          bestBidNetWei: trace.netProfitWei ?? "0",
          bestBidGasUsed: trace.gasUsed ?? "0",
          bestBidBaseGasCostWei: "0",
          bestBidAmountInWeth: "0",
          maxGrossWei: trace.grossProfitWei ?? "0",
          fastestEvalMs: trace.totalMs > 0 ? trace.totalMs : null,
          edgeIds: Object.freeze([...(trace.edgeIds ?? [])]),
          victimOrigin: "bundled" as const,
          channels: Object.freeze([trace.source]),
          bestBidLoweredMode: null,
          bestBidSubmittedAtMs: trace.receivedAtMs ?? null,
        }),
      );
    }
  }
  const mergedBundled = [...byBundledHash.values()].sort(
    (a, b) => b.maxTargetBlock - a.maxTargetBlock || a.victimTxHash.localeCompare(b.victimTxHash),
  );

  // Compute tight observed block window of this run so `--victim-mode seen` on a stopped run
  // never bleeds into a later live run sharing `/opt/mev-cloud/manual-live/orderflow-journal`.
  const shadowMinBlk =
    mergedBundled.length > 0 ? Math.min(...mergedBundled.map((g) => g.minTargetBlock)) : null;
  const shadowMaxBlk =
    mergedBundled.length > 0 ? Math.max(...mergedBundled.map((g) => g.maxTargetBlock)) : null;

  const frBlocks = flightRecorder.available
    ? flightRecorder.traces.map((t) => t.targetBlock).filter((b) => b > 0)
    : [];
  const frMinBlk = frBlocks.length > 0 ? Math.min(...frBlocks) : null;
  const frMaxBlk = frBlocks.length > 0 ? Math.max(...frBlocks) : null;

  const naturalFrom =
    runInfo.windowFromBlock ??
    runInfo.observedMinBlock ??
    (shadowMinBlk !== null ? shadowMinBlk - 1 : frMinBlk !== null ? frMinBlk - 1 : null);
  const naturalTo =
    runInfo.observedMaxBlock ??
    (runInfo.permitStatus === "stopped" && shadowMaxBlk !== null ? shadowMaxBlk : null) ??
    runInfo.windowToBlock ??
    shadowMaxBlk ??
    frMaxBlk;

  const effectiveFromBlock = input.fromBlock ?? naturalFrom;
  const effectiveToBlock = input.toBlock ?? naturalTo;

  const sourceMode: "flight-recorder" | "legacy-run-artifacts" = flightRecorder.available
    ? "flight-recorder"
    : "legacy-run-artifacts";

  if (input.victimMode === "bundled" || input.victimMode === "block-bribed-atomic") {
    const finalBundled = input.limit !== undefined ? mergedBundled.slice(0, input.limit) : mergedBundled;
    return Object.freeze({
      runInfo,
      victimMode: input.victimMode,
      groups: Object.freeze(finalBundled),
      effectiveFromBlock,
      effectiveToBlock,
      stats: Object.freeze({
        sourceMode,
        flightRecorderTracesCount: flightRecorder.traces.length,
        shadowFilesRead: Object.freeze(shadowFiles.map((s) => s.file)),
        bundledVictims: finalBundled.length,
        seenAdmittedVictimsInWindow: 0,
        seenFilteredDropVictimsInWindow: 0,
        seenOnlyVictims: 0,
        totalVictims: finalBundled.length,
      }),
    });
  }

  // `--victim-mode seen`: prefer FlightRecorder victim traces when present, seamlessly supplemented
  // by (or falling back to) `orderflow-journal` strictly filtered to `tx_admitted` / `tx_filtered_drop`.
  const journalDir = resolveOrderflowJournalDirForRun(runInfo.runDir, input.orderflowJournalDir, {
    usedSudoReader: runInfo.usedSudoReader,
    ...(runInfo.hasLocalOrderflowJournal !== undefined
      ? { hasLocalOrderflowJournal: runInfo.hasLocalOrderflowJournal }
      : {}),
  });
  const byVictim = new Map<string, ShadowSubmissionGroup>(byBundledHash);

  let seenAdmittedCount = 0;
  let seenFilteredDropCount = 0;
  let seenStateStreamAddressesCount = 0;
  let journalGapMarkersCount = 0;
  const seenOnlyGroups: ShadowSubmissionGroup[] = [];

  interface SeenTxAcc {
    readonly txHash: string;
    minTargetBlock: number;
    maxTargetBlock: number;
    readonly sources: Set<string>;
    readonly firstSeenAtMs: number;
  }
  const seenMap = new Map<string, SeenTxAcc>();
  const addSeen = (hash: string, targetBlock: number, source: string, seenAtMs: number): void => {
    const existing = seenMap.get(hash);
    if (!existing) {
      seenMap.set(hash, {
        txHash: hash,
        minTargetBlock: targetBlock,
        maxTargetBlock: targetBlock,
        sources: new Set([source]),
        firstSeenAtMs: seenAtMs,
      });
    } else {
      if (targetBlock > 0 && (existing.minTargetBlock === 0 || targetBlock < existing.minTargetBlock)) {
        existing.minTargetBlock = targetBlock;
      }
      if (targetBlock > existing.maxTargetBlock) existing.maxTargetBlock = targetBlock;
      existing.sources.add(source);
    }
  };

  if (flightRecorder.available) {
    for (const trace of flightRecorder.traces) {
      if (trace.kind !== "victim_tx" || !trace.victimTxHash) continue;
      const isFilteredDrop =
        trace.terminalStageId <= STAGE_ID.S1_ADMIT && trace.stallCode !== STALL_CODE.OK;
      if (isFilteredDrop && !input.includeFilteredDrops) continue;
      if (effectiveFromBlock !== null && trace.targetBlock > 0 && trace.targetBlock < effectiveFromBlock) continue;
      if (effectiveToBlock !== null && trace.targetBlock > effectiveToBlock + 1) continue;
      if (isFilteredDrop) seenFilteredDropCount++;
      else seenAdmittedCount++;
      addSeen(trace.victimTxHash.toLowerCase(), trace.targetBlock, trace.source, trace.receivedAtMs ?? 0);
    }
  }

  if (effectiveFromBlock !== null && effectiveToBlock !== null && effectiveToBlock >= effectiveFromBlock) {
    const { records } = readOrderflowSegmentsInRangeWithIntegrity(
      journalDir,
      Math.max(0, effectiveFromBlock - 2),
      effectiveToBlock,
    );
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
      const hash = rec.hash.toLowerCase();
      if (!flightRecorder.available || !seenMap.has(hash)) {
        if (rec.kind === "tx_admitted") seenAdmittedCount++;
        else seenFilteredDropCount++;
      }
      addSeen(hash, targetBlock, rec.source, rec.seenAtMs);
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

  seenOnlyGroups.sort((a, b) => b.maxTargetBlock - a.maxTargetBlock || a.victimTxHash.localeCompare(b.victimTxHash));
  // Keep bundled victims first (newest first), followed by seen-only victims (newest first)
  // so `--limit N` never crowds out our actually-submitted bundles.
  const mergedAll = [...mergedBundled, ...seenOnlyGroups];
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
      sourceMode,
      flightRecorderTracesCount: flightRecorder.traces.length,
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

export const loadLiveRunVictims = loadLiveRunVictimGroups;
