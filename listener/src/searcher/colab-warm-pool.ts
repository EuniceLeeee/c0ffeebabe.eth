import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  resolveColabRunnerConfig,
  type ColabCliExecResult,
  type ColabCliTransport,
  type ColabRunnerConfig,
  type ResolvedColabRunnerConfig,
} from "./colab-a100-runner.js";
import { DEFAULT_PARQUET_STORE_URI, getGcsBearerToken } from "./parquet-trace-engine.js";

export const DEFAULT_WARM_POOL_STATE_FILE = "/opt/mev-cloud/colab-pool/pool-state.json";
export const DEFAULT_WARM_POOL_TARGET_COUNT = 3;
export const DEFAULT_WARM_POOL_MIN_READY = 2;
export const DEFAULT_WARM_POOL_REGION_PREFIX = "use4";
export const DEFAULT_WARM_POOL_SESSION_PREFIX = "mev-pool-use4-";
export const DEFAULT_WARM_POOL_HEARTBEAT_MS = 20 * 60_000;
export const DEFAULT_WARM_POOL_POLL_MS = 60_000;
export const DEFAULT_BURST_IDLE_STOP_MS = 15 * 60_000;
export const DEFAULT_WARM_POOL_BACKOFF_STEP_MS = 5 * 60_000;
export const DEFAULT_WARM_POOL_BACKOFF_MAX_MS = 120 * 60_000;

/**
 * Progressive linear backoff for warm-pool slot grabs on allocation refusal / rate limit:
 * +5m per consecutive failure (5m -> 10m -> 15m -> ... -> 120m / 2h cap) so Colab's
 * assignment cooldown actually recovers instead of being re-triggered every 5m.
 */
export function computeWarmPoolGrabBackoffMs(
  consecutiveFailures: number,
  stepMs = DEFAULT_WARM_POOL_BACKOFF_STEP_MS,
  maxMs = DEFAULT_WARM_POOL_BACKOFF_MAX_MS,
): number {
  const safeStep = Math.max(1, stepMs);
  const safeMax = Math.max(safeStep, maxMs);
  const count = Math.max(1, Math.floor(consecutiveFailures));
  return Math.min(safeMax, count * safeStep);
}

export interface WarmPoolSessionRecord {
  readonly slot: number;
  readonly sessionName: string;
  readonly endpoint: string;
  readonly hardware: string;
  readonly shape: string;
  readonly regionPrefix: string;
  readonly bootstrappedAtMs: number;
  readonly lastHeartbeatAtMs: number;
  readonly freeDiskGiB?: number;
  readonly prewarmStartedForUri?: string;
  readonly prewarmCachedShards?: number;
  readonly prewarmTotalShards?: number;
  readonly prewarmComplete?: boolean;
  readonly bootstrapped?: boolean;
}

export interface BurstLeaseRecord {
  readonly sessionName: string;
  readonly endpoint: string;
  readonly hardware: string;
  readonly createdAtMs: number;
  readonly lastActiveAtMs: number;
}

export interface WarmPoolStateFile {
  readonly schemaVersion: 1;
  readonly updatedAtMs: number;
  readonly targetCount: number;
  readonly minReadyToSkipGrab: number;
  readonly regionPrefix: string;
  readonly consecutiveRateLimitFailures: number;
  readonly nextRetryNotBeforeMs: number;
  readonly sessions: readonly WarmPoolSessionRecord[];
  readonly burstLeases?: readonly BurstLeaseRecord[];
}

export interface ParsedColabServerAssignment {
  readonly name: string;
  readonly endpoint: string;
  readonly hardware: string;
  readonly shape: string;
  readonly variant: string;
  readonly raw: string;
}

export interface WarmPoolManagerOptions {
  readonly stateFilePath?: string;
  readonly targetCount?: number;
  readonly minReadyToSkipGrab?: number;
  readonly regionPrefix?: string;
  readonly sessionPrefix?: string;
  readonly heartbeatIntervalMs?: number;
  readonly pollIntervalMs?: number;
  readonly burstIdleStopMs?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly nonTargetRedrawPauseMs?: number;
  readonly maxDrawsPerTick?: number;
  readonly colabConfig?: Partial<ColabRunnerConfig>;
  readonly transport?: ColabCliTransport;
  readonly unassignEndpointFn?: (endpoint: string, cfg: ResolvedColabRunnerConfig) => Promise<void>;
  readonly prewarmFullStore?: boolean;
  readonly parquetStoreUri?: string;
  readonly nowFn?: () => number;
  readonly sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const WARM_BOOTSTRAP_AND_IDLE_PY = `#!/usr/bin/env python3
import json
import os
import platform
import shutil
import subprocess

TOOLS_DIR = "/content/.mev-tools"
CACHE_DIR = "/content/parquet-cache"
DUCKDB_URL = "https://install.duckdb.org/v2.0.1/duckdb-cli-linux-amd64.tar.gz"
NODE_URL = "https://nodejs.org/dist/v22.14.0/node-v22.14.0-linux-x64.tar.xz"

os.makedirs(TOOLS_DIR, exist_ok=True)
os.makedirs(CACHE_DIR, exist_ok=True)

duck_cached = os.path.join(TOOLS_DIR, "duckdb", "duckdb")
duck_bin = duck_cached if os.path.isfile(duck_cached) else shutil.which("duckdb")
if not duck_bin:
    ddir = os.path.join(TOOLS_DIR, "duckdb")
    os.makedirs(ddir, exist_ok=True)
    tgz = "/dev/shm/duckdb_cli_warm.tar.gz"
    subprocess.run(["curl", "-fsSL", DUCKDB_URL, "-o", tgz], check=True)
    subprocess.run(["tar", "-xzf", tgz, "-C", ddir], check=True)
    os.unlink(tgz)
    os.chmod(duck_cached, 0o755)
    duck_bin = duck_cached

subprocess.run(
    [duck_bin, "-c", "INSTALL httpfs; LOAD httpfs;"],
    check=True,
    stdout=subprocess.DEVNULL,
    stderr=subprocess.PIPE,
    text=True,
)

node_cached = os.path.join(TOOLS_DIR, "node", "bin", "node")
node_ready = os.path.isfile(node_cached)
if not node_ready:
    existing = shutil.which("node")
    if existing:
        try:
            ver = subprocess.check_output(
                [existing, "-e", "console.log(process.versions.node.split('.')[0])"],
                text=True,
            ).strip()
            if int(ver) >= 20:
                node_ready = True
        except Exception:
            pass
if not node_ready:
    ndir = os.path.join(TOOLS_DIR, "node")
    txz = "/dev/shm/node_warm.tar.xz"
    subprocess.run(["curl", "-fsSL", NODE_URL, "-o", txz], check=True)
    subprocess.run(["tar", "-xJf", txz, "-C", TOOLS_DIR], check=True)
    os.unlink(txz)
    extracted = os.path.join(TOOLS_DIR, "node-v22.14.0-linux-x64")
    if os.path.exists(ndir):
        shutil.rmtree(ndir)
    os.rename(extracted, ndir)

# Ensure minimal idle keepalive helper daemon is running once per VM (0% CPU sleep)
pid_file = "/content/.mev_warm_idle.pid"
alive = False
if os.path.isfile(pid_file):
    try:
        old_pid = int(open(pid_file, "r").read().strip())
        os.kill(old_pid, 0)
        alive = True
    except Exception:
        alive = False
if not alive:
    idle_proc = subprocess.Popen(
        ["python3", "-c", "import time\\nwhile True:\\n    time.sleep(300)\\n"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    with open(pid_file, "w") as pf:
        pf.write(str(idle_proc.pid))

free_gib = round(shutil.disk_usage("/content").free / (1024 ** 3), 2)
print("__MEV_WARM_BOOTSTRAP_JSON__=" + json.dumps({
    "hostname": platform.node(),
    "cpus": os.cpu_count() or 2,
    "freeDiskGiB": free_gib,
}), flush=True)
`;

const WARM_HEARTBEAT_PY = [
  "import json, os, shutil",
  "os.makedirs('/content/parquet-cache', exist_ok=True)",
  "free_gib = round(shutil.disk_usage('/content').free / (1024 ** 3), 2)",
  "pw = {}",
  "if os.path.isfile('/content/parquet-cache/.prewarm_status.json'):",
  "    try:",
  "        pw = json.load(open('/content/parquet-cache/.prewarm_status.json', 'r'))",
  "    except Exception:",
  "        pw = {}",
  "print('__MEV_WARM_HEARTBEAT_JSON__=' + json.dumps({'ok': True, 'freeDiskGiB': free_gib, 'prewarm': pw}), flush=True)",
].join("\n");

const WARM_PREWARM_WORKER_PY = `#!/usr/bin/env python3
import concurrent.futures
import http.client
import json
import os
import shutil
import subprocess
import sys
import threading
import time
import urllib.parse

CACHE_DIR = "/content/parquet-cache"
STATUS_FILE = "/content/parquet-cache/.prewarm_status.json"
PID_FILE = "/content/.mev_prewarm.pid"
TOK_FILE = "/content/.mev_warm_gcs_tok"
MIN_FREE_BYTES = 25 * (1024 ** 3)
_tls = threading.local()

def gcs_get_bytes(bucket, obj_name, token):
    req_path = f"/storage/v1/b/{urllib.parse.quote(bucket, safe='')}/o/{urllib.parse.quote(obj_name, safe='')}?alt=media"
    for attempt in range(3):
        conn = getattr(_tls, "conn", None)
        try:
            if conn is None:
                conn = http.client.HTTPSConnection("storage.googleapis.com", timeout=60)
                _tls.conn = conn
            conn.request("GET", req_path, headers={"Authorization": f"Bearer {token}"})
            resp = conn.getresponse()
            body = resp.read()
            if resp.status == 200:
                return body
            if attempt < 2:
                conn.close()
                _tls.conn = None
                time.sleep(0.5 * (attempt + 1))
                continue
            return None
        except Exception:
            try:
                if conn:
                    conn.close()
            except Exception:
                pass
            _tls.conn = None
    return None

def write_status(obj):
    tmp = STATUS_FILE + f".tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f)
    os.replace(tmp, STATUS_FILE)

def run_daemon(store_uri, token):
    rest = store_uri[len("gs://"):].rstrip("/")
    slash = rest.find("/")
    bucket = rest[:slash]
    prefix = rest[slash + 1:]
    mf_raw = gcs_get_bytes(bucket, f"{prefix}/manifest.json", token)
    if not mf_raw:
        return
    mf = json.loads(mf_raw.decode("utf-8"))
    all_objs = []
    for seg in mf.get("segments", []):
        seg_id = seg["id"]
        idx_raw = gcs_get_bytes(bucket, f"{prefix}/{seg_id}/_shard-index.json", token)
        if not idx_raw:
            continue
        entries = json.loads(idx_raw.decode("utf-8"))
        for e in entries:
            fname = e["file"]
            all_objs.append(f"{prefix}/{seg_id}/{fname}")

    total = len(all_objs)
    missing = []
    cached = 0
    for obj_name in all_objs:
        lp = os.path.join(CACHE_DIR, bucket, obj_name)
        if os.path.isfile(lp) and os.path.getsize(lp) > 0:
            cached += 1
        else:
            missing.append((obj_name, lp))

    write_status({"storeUri": store_uri, "total": total, "cached": cached, "complete": len(missing) == 0, "updatedAt": time.time()})
    if not missing:
        return

    done_lock = threading.Lock()
    state_cnt = [cached]

    def fetch_one(pair):
        obj_name, lp = pair
        try:
            if shutil.disk_usage(CACHE_DIR).free <= MIN_FREE_BYTES:
                return False
        except Exception:
            return False
        data = gcs_get_bytes(bucket, obj_name, token)
        if not data:
            return False
        os.makedirs(os.path.dirname(lp), exist_ok=True)
        tmp = f"{lp}.prewarm.{os.getpid()}.{threading.get_ident()}"
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, lp)
        with done_lock:
            state_cnt[0] += 1
            if state_cnt[0] % 250 == 0 or state_cnt[0] == total:
                write_status({"storeUri": store_uri, "total": total, "cached": state_cnt[0], "complete": state_cnt[0] == total, "updatedAt": time.time()})
        return True

    with concurrent.futures.ThreadPoolExecutor(max_workers=24) as pool:
        list(pool.map(fetch_one, missing))

    write_status({"storeUri": store_uri, "total": total, "cached": state_cnt[0], "complete": state_cnt[0] == total, "updatedAt": time.time()})

if __name__ == "__main__":
    if len(sys.argv) >= 3 and sys.argv[1] == "--worker":
        s_uri = sys.argv[2]
        tok = ""
        if os.path.isfile(TOK_FILE):
            with open(TOK_FILE, "r", encoding="utf-8") as tf:
                tok = tf.read().strip()
            try:
                os.unlink(TOK_FILE)
            except OSError:
                pass
        if tok:
            run_daemon(s_uri, tok)
        sys.exit(0)

    store_uri = sys.argv[1]
    os.makedirs("/content/.mev-tools", exist_ok=True)
    os.makedirs(CACHE_DIR, exist_ok=True)
    worker_script = "/content/.mev-tools/prewarm_parquet.py"
    with open(__file__, "r", encoding="utf-8") as src_f:
        code_txt = src_f.read()
    with open(worker_script, "w", encoding="utf-8") as dst_f:
        dst_f.write(code_txt)

    already_running = False
    if os.path.isfile(PID_FILE):
        try:
            old_pid = int(open(PID_FILE, "r").read().strip())
            os.kill(old_pid, 0)
            already_running = True
        except Exception:
            already_running = False

    pw = {}
    if os.path.isfile(STATUS_FILE):
        try:
            pw = json.load(open(STATUS_FILE, "r"))
        except Exception:
            pw = {}

    if not already_running and not (pw.get("storeUri") == store_uri and pw.get("complete") is True):
        proc = subprocess.Popen(
            ["nice", "-n", "15", "python3", worker_script, "--worker", store_uri],
            stdout=open("/content/.mev-tools/prewarm.log", "a"),
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        with open(PID_FILE, "w") as pf:
            pf.write(str(proc.pid))
        print("__MEV_PREWARM_LAUNCHED__=" + json.dumps({"launched": True, "pid": proc.pid, "status": pw}), flush=True)
    else:
        if os.path.isfile(TOK_FILE):
            try:
                os.unlink(TOK_FILE)
            except OSError:
                pass
        print("__MEV_PREWARM_LAUNCHED__=" + json.dumps({"launched": False, "alreadyRunning": already_running, "status": pw}), flush=True)
`;

export function parseColabSessionsOutput(rawStdout: string): ParsedColabServerAssignment[] {
  const out: ParsedColabServerAssignment[] = [];
  for (const rawLine of rawStdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    // Example: "[mev-pool-use4-1] m-hm-use4b0-xxx | Hardware: CPU | Shape: High-RAM | Variant: DEFAULT"
    const m =
      /^\[([^\]]+)\]\s+(\S+)\s+\|\s+Hardware:\s*([^|]+?)\s*\|\s*Shape:\s*([^|]+?)\s*\|\s*Variant:\s*([^|]+?)(?:\s*\|\s*Status:.*)?$/.exec(
        line,
      );
    if (m) {
      out.push({
        name: m[1]!.trim(),
        endpoint: m[2]!.trim(),
        hardware: m[3]!.trim(),
        shape: m[4]!.trim(),
        variant: m[5]!.trim(),
        raw: line,
      });
      continue;
    }
    const fallback = /^\[([^\]]+)\]\s+(\S+)\s+\|\s+Hardware:\s*([^|]+)/.exec(line);
    if (fallback) {
      out.push({
        name: fallback[1]!.trim(),
        endpoint: fallback[2]!.trim(),
        hardware: fallback[3]!.trim(),
        shape: "unknown",
        variant: "unknown",
        raw: line,
      });
    }
  }
  return out;
}

export function isMatchingRegionEndpoint(endpoint: string, regionPrefix = DEFAULT_WARM_POOL_REGION_PREFIX): boolean {
  const escaped = regionPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|-)${escaped}[a-z0-9]`, "i");
  return re.test(endpoint);
}

export function isRateLimitOrQuotaAllocationError(output: string): boolean {
  return /Allocation refused|precondition failed|TooManyAssignments|too many active sessions|usage or capacity limit|429|rate.?limit|quota|timed out|exit=124/i.test(
    output,
  );
}

export function summarizeColabCliError(stdout: string, stderr: string, exitCode: number): string {
  const isIgnorableLine = (line: string): boolean =>
    /^\[colab\]\s*(?:A new version of Colab CLI is available|Creating session\b|Authenticating\b|Using cached\b)/i.test(
      line,
    );
  const pickMeaningful = (raw: string): string[] =>
    raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !isIgnorableLine(l));
  const stderrLines = pickMeaningful(stderr);
  const stdoutLines = pickMeaningful(stdout);
  const lines = stderrLines.length > 0 ? stderrLines : stdoutLines;
  if (lines.length === 0) return `exit=${exitCode}`;
  return lines.slice(0, 2).join(" | ").slice(0, 220);
}

export function readWarmPoolStateSync(stateFilePath = resolveWarmPoolStatePath()): WarmPoolStateFile | null {
  try {
    if (!fs.existsSync(stateFilePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(stateFilePath, "utf8")) as WarmPoolStateFile;
    if (!parsed || parsed.schemaVersion !== 1 || !Array.isArray(parsed.sessions)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function writeWarmPoolStateAtomic(stateFilePath: string, state: WarmPoolStateFile): Promise<void> {
  const resolved = path.resolve(stateFilePath);
  await fsp.mkdir(path.dirname(resolved), { recursive: true });
  const tmp = `${resolved}.tmp.${process.pid}.${randomUUID()}`;
  await fsp.writeFile(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o644 });
  await fsp.rename(tmp, resolved);
}

export function resolveWarmPoolStatePath(explicitPath?: string): string {
  return path.resolve(
    explicitPath?.trim() || process.env.MEV_COLAB_WARM_POOL_STATE_FILE?.trim() || DEFAULT_WARM_POOL_STATE_FILE,
  );
}

function buildGlobalArgs(cfg: ResolvedColabRunnerConfig): string[] {
  const args = ["--auth", cfg.authMode];
  if (cfg.configPath) args.push("--config", cfg.configPath);
  return args;
}

function buildEnv(cfg: ResolvedColabRunnerConfig): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (cfg.adcFile) env.GOOGLE_APPLICATION_CREDENTIALS = cfg.adcFile;
  return env;
}

async function defaultExecCli(options: {
  readonly bin: string;
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}): Promise<ColabCliExecResult> {
  const { spawn } = await import("node:child_process");
  return new Promise<ColabCliExecResult>((resolve, reject) => {
    const child = spawn(options.bin, [...options.args], {
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGTERM");
            setTimeout(() => child.kill("SIGKILL"), 3_000).unref?.();
          }, options.timeoutMs)
        : null;
    timer?.unref?.();
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({
        exitCode: timedOut ? 124 : (code ?? 1),
        stdout,
        stderr: timedOut ? `${stderr}\n[colab-warm-pool] command timed out` : stderr,
      });
    });
  });
}

export async function defaultUnassignEndpoint(
  endpoint: string,
  cfg: ResolvedColabRunnerConfig,
): Promise<void> {
  const venvPy = "/home/eunice/.local/share/colab-cli-venv/bin/python3";
  if (!fs.existsSync(venvPy) || path.basename(cfg.colabBin) === "fake-colab") {
    return;
  }
  const pyCode = [
    "import sys",
    "from colab_cli.auth import AuthProvider",
    "from colab_cli.common import state",
    `state.auth_provider = AuthProvider.${cfg.authMode === "adc" ? "ADC" : "OAUTH2"}`,
    cfg.configPath ? `state.config_path = ${JSON.stringify(cfg.configPath)}` : "",
    "try:",
    `    state.client.unassign(${JSON.stringify(endpoint)})`,
    "except Exception as e:",
    "    if 'Not Found' not in str(e):",
    "        raise",
  ]
    .filter(Boolean)
    .join("\n");
  await defaultExecCli({
    bin: venvPy,
    args: ["-c", pyCode],
    env: buildEnv(cfg),
    timeoutMs: 30_000,
  }).catch(() => {});
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function ensureSessionFullStorePrewarm(
  execCli: (opts: {
    readonly bin: string;
    readonly args: readonly string[];
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
  }) => Promise<ColabCliExecResult>,
  cfg: ResolvedColabRunnerConfig,
  sessionName: string,
  storeUri: string,
): Promise<{ cached?: number; total?: number; complete?: boolean }> {
  if (!storeUri.startsWith("gs://")) return {};
  let token = "";
  try {
    token = getGcsBearerToken().trim();
  } catch {
    return {};
  }
  if (token.length < 10) return {};

  const shmDir = fs.existsSync("/dev/shm") ? "/dev/shm" : "/tmp";
  const tokPath = path.join(shmDir, `.mev-warm-tok-${process.pid}-${randomUUID()}`);
  const pyPath = path.join(shmDir, `.mev-prewarm-${process.pid}-${randomUUID()}.py`);
  await fsp.writeFile(tokPath, token, { mode: 0o600 });
  await fsp.writeFile(pyPath, WARM_PREWARM_WORKER_PY, { mode: 0o600 });
  try {
    const upTok = await execCli({
      bin: cfg.colabBin,
      args: [...buildGlobalArgs(cfg), "upload", "-s", sessionName, tokPath, "content/.mev_warm_gcs_tok"],
      env: buildEnv(cfg),
      timeoutMs: 30_000,
    });
    if (upTok.exitCode !== 0) return {};
    const upPy = await execCli({
      bin: cfg.colabBin,
      args: [...buildGlobalArgs(cfg), "upload", "-s", sessionName, pyPath, "content/.mev-tools/launch_prewarm.py"],
      env: buildEnv(cfg),
      timeoutMs: 30_000,
    });
    if (upPy.exitCode !== 0) return {};
    const launcher = `import subprocess, sys\np = subprocess.run(['python3', '/content/.mev-tools/launch_prewarm.py', ${JSON.stringify(storeUri)}], capture_output=True, text=True)\nsys.stdout.write(p.stdout)\n`;
    const runRes = await execInlinePythonOnSession(execCli, cfg, sessionName, launcher, 30_000);
    const meta = parseJsonMarker(runRes.stdout, "__MEV_PREWARM_LAUNCHED__=");
    const st = (meta?.status as Record<string, unknown> | undefined) ?? {};
    if (meta?.launched) {
      console.error(
        `[colab-warm-pool] launched full-65GB background prewarm on '${sessionName}' from ${storeUri} ($0 us-east4 same-region)...`,
      );
    }
    return {
      ...(typeof st.cached === "number" ? { cached: st.cached } : {}),
      ...(typeof st.total === "number" ? { total: st.total } : {}),
      ...(typeof st.complete === "boolean" ? { complete: st.complete } : {}),
    };
  } finally {
    await fsp.rm(tokPath, { force: true }).catch(() => {});
    await fsp.rm(pyPath, { force: true }).catch(() => {});
  }
}

async function execInlinePythonOnSession(
  execCli: (opts: {
    readonly bin: string;
    readonly args: readonly string[];
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
  }) => Promise<ColabCliExecResult>,
  cfg: ResolvedColabRunnerConfig,
  sessionName: string,
  pySource: string,
  timeoutMs: number,
): Promise<ColabCliExecResult> {
  const tmpPy = path.join(
    fs.existsSync("/dev/shm") ? "/dev/shm" : "/tmp",
    `.mev-warm-${process.pid}-${randomUUID()}.py`,
  );
  await fsp.writeFile(tmpPy, pySource, { mode: 0o600 });
  try {
    return await execCli({
      bin: cfg.colabBin,
      args: [...buildGlobalArgs(cfg), "exec", "-s", sessionName, "--timeout", String(Math.ceil(timeoutMs / 1000)), "-f", tmpPy],
      env: buildEnv(cfg),
      timeoutMs: timeoutMs + 15_000,
    });
  } finally {
    await fsp.rm(tmpPy, { force: true }).catch(() => {});
  }
}

/**
 * Inspect currently ready warm-pool sessions (`mev-pool-use4-*`) verified against live
 * `colab sessions` listing. Used by `colab-a100-runner.ts` at startup: when ready count >= 2,
 * the scanner skips all VM provisioning and reuses these warm machines directly.
 */
export async function resolveReadyWarmPoolSessions(options: {
  readonly stateFilePath?: string;
  readonly minReady?: number;
  readonly regionPrefix?: string;
  readonly sessionPrefix?: string;
  readonly cfg: ResolvedColabRunnerConfig;
  readonly execCli: (opts: {
    readonly bin: string;
    readonly args: readonly string[];
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
  }) => Promise<ColabCliExecResult>;
}): Promise<{
  readonly readySessions: readonly WarmPoolSessionRecord[];
  readonly sufficientToSkipGrab: boolean;
  readonly minReady: number;
  readonly targetCount: number;
  readonly hasSavedState: boolean;
}> {
  const statePath = resolveWarmPoolStatePath(options.stateFilePath);
  const saved = readWarmPoolStateSync(statePath);
  const envMinRaw = Number(process.env.MEV_COLAB_WARM_POOL_MIN_READY ?? "");
  const minReady =
    options.minReady ??
    (Number.isInteger(envMinRaw) && envMinRaw >= 1 ? envMinRaw : (saved?.minReadyToSkipGrab ?? DEFAULT_WARM_POOL_MIN_READY));
  const targetCount = saved?.targetCount ?? DEFAULT_WARM_POOL_TARGET_COUNT;
  const regionPrefix = options.regionPrefix ?? saved?.regionPrefix ?? DEFAULT_WARM_POOL_REGION_PREFIX;
  const sessionPrefix = options.sessionPrefix ?? DEFAULT_WARM_POOL_SESSION_PREFIX;

  const sessRes = await options.execCli({
    bin: options.cfg.colabBin,
    args: [...buildGlobalArgs(options.cfg), "sessions"],
    env: buildEnv(options.cfg),
    timeoutMs: 30_000,
  });
  if (sessRes.exitCode !== 0) {
    return { readySessions: [], sufficientToSkipGrab: false, minReady, targetCount, hasSavedState: saved !== null };
  }

  const liveAssignments = parseColabSessionsOutput(sessRes.stdout);
  const savedByName = new Map((saved?.sessions ?? []).map((s) => [s.sessionName, s]));
  const ready: WarmPoolSessionRecord[] = [];

  for (const live of liveAssignments) {
    if (!live.name.startsWith(sessionPrefix)) continue;
    if (!isMatchingRegionEndpoint(live.endpoint, regionPrefix)) continue;
    const prior = savedByName.get(live.name);
    const slotMatch = /(\d+)$/.exec(live.name);
    const slot = prior?.slot ?? (slotMatch ? Number(slotMatch[1]) : ready.length + 1);
    const bootstrapped = saved === null ? true : prior?.endpoint === live.endpoint;
    ready.push({
      slot,
      sessionName: live.name,
      endpoint: live.endpoint,
      hardware: prior?.hardware ?? live.hardware,
      shape: prior?.shape ?? live.shape,
      regionPrefix,
      bootstrappedAtMs: prior?.bootstrappedAtMs ?? Date.now(),
      lastHeartbeatAtMs: Date.now(),
      bootstrapped,
      ...(prior?.freeDiskGiB !== undefined ? { freeDiskGiB: prior.freeDiskGiB } : {}),
    });
  }

  ready.sort((a, b) => a.slot - b.slot || a.sessionName.localeCompare(b.sessionName));
  return {
    readySessions: ready,
    sufficientToSkipGrab: ready.length >= minReady,
    minReady,
    targetCount,
    hasSavedState: saved !== null,
  };
}

/**
 * Run a single reconciliation tick of the standalone `us-east4` `CPU-HM` daily warm pool:
 * 1. Cleans `[?]` orphaned server assignments or wrong-region `mev-pool-*` assignments.
 * 2. Sends 20-min keepalive heartbeats to active warm `mev-pool-use4-*` sessions.
 * 3. Reaps temporary burst `TPU`/`L4` leases (`mev-burst-*`) idle >= 15 minutes.
 * 4. Fills missing `mev-pool-use4-1..3` slots (`CPU-HM` in `use4*`), closing non-`use4*`
 *    draws immediately and backing off `1m -> 2m -> 3m -> 4m -> 5m -> every 5m` on rate-limit.
 */
export async function reconcileWarmPoolOnce(
  options: WarmPoolManagerOptions = {},
  signal?: AbortSignal,
): Promise<WarmPoolStateFile> {
  const cfg = resolveColabRunnerConfig(options.colabConfig);
  const execCli = options.transport ? options.transport.execCli.bind(options.transport) : defaultExecCli;
  const unassignFn = options.unassignEndpointFn ?? defaultUnassignEndpoint;
  const now = options.nowFn ?? Date.now;
  const sleep = options.sleepFn ?? defaultSleep;

  const statePath = resolveWarmPoolStatePath(options.stateFilePath);
  const prior = readWarmPoolStateSync(statePath);
  const targetCount = options.targetCount ?? Number(process.env.MEV_COLAB_WARM_POOL_SIZE || DEFAULT_WARM_POOL_TARGET_COUNT);
  const minReadyToSkipGrab =
    options.minReadyToSkipGrab ?? Number(process.env.MEV_COLAB_WARM_POOL_MIN_READY || DEFAULT_WARM_POOL_MIN_READY);
  const regionPrefix = options.regionPrefix ?? DEFAULT_WARM_POOL_REGION_PREFIX;
  const sessionPrefix = options.sessionPrefix ?? DEFAULT_WARM_POOL_SESSION_PREFIX;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_WARM_POOL_HEARTBEAT_MS;
  const burstIdleStopMs = options.burstIdleStopMs ?? DEFAULT_BURST_IDLE_STOP_MS;
  const baseBackoffMs =
    options.baseBackoffMs ?? (Number(process.env.MEV_COLAB_WARM_POOL_BACKOFF_STEP_MS) || DEFAULT_WARM_POOL_BACKOFF_STEP_MS);
  const maxBackoffMs =
    options.maxBackoffMs ?? (Number(process.env.MEV_COLAB_WARM_POOL_BACKOFF_MAX_MS) || DEFAULT_WARM_POOL_BACKOFF_MAX_MS);
  const nonTargetRedrawPauseMs = options.nonTargetRedrawPauseMs ?? 5_000;
  const maxDrawsPerTick = options.maxDrawsPerTick ?? 4;

  let consecutiveFailures = prior?.consecutiveRateLimitFailures ?? 0;
  let nextRetryNotBeforeMs = prior?.nextRetryNotBeforeMs ?? 0;

  const listRes = await execCli({
    bin: cfg.colabBin,
    args: [...buildGlobalArgs(cfg), "sessions"],
    env: buildEnv(cfg),
    timeoutMs: 30_000,
  });
  assert.equal(
    listRes.exitCode,
    0,
    `colab sessions failed (${listRes.exitCode}): ${summarizeColabCliError(listRes.stdout, listRes.stderr, listRes.exitCode)}`,
  );

  const liveList = parseColabSessionsOutput(listRes.stdout);
  const priorByName = new Map((prior?.sessions ?? []).map((s) => [s.sessionName, s]));
  const verifiedWarmBySlot = new Map<number, WarmPoolSessionRecord>();
  const keptBurstLeases: BurstLeaseRecord[] = [];
  const priorBurstByName = new Map((prior?.burstLeases ?? []).map((b) => [b.sessionName, b]));

  for (const item of liveList) {
    if (signal?.aborted) break;

    // 1. Clean unnamed `[?]` orphan server assignments immediately
    if (item.name === "?") {
      console.error(`[colab-warm-pool] cleaning unnamed [?] orphan endpoint '${item.endpoint}' (${item.hardware})...`);
      await unassignFn(item.endpoint, cfg);
      await execCli({
        bin: cfg.colabBin,
        args: [...buildGlobalArgs(cfg), "stop"],
        env: buildEnv(cfg),
        timeoutMs: 30_000,
      }).catch(() => {});
      continue;
    }

    // 2. Reap idle temporary burst TPU/L4 sessions (`mev-burst-*`) after 15m idle window
    if (item.name.startsWith("mev-burst-")) {
      const existingLease = priorBurstByName.get(item.name);
      const curNow = now();
      const lease: BurstLeaseRecord = existingLease ?? {
        sessionName: item.name,
        endpoint: item.endpoint,
        hardware: item.hardware,
        createdAtMs: curNow,
        lastActiveAtMs: curNow,
      };
      if (curNow - lease.lastActiveAtMs >= burstIdleStopMs) {
        console.error(
          `[colab-warm-pool] stopping idle burst session '${item.name}' (${item.hardware}, idle ${Math.round((curNow - lease.lastActiveAtMs) / 60_000)}m)...`,
        );
        await execCli({
          bin: cfg.colabBin,
          args: [...buildGlobalArgs(cfg), "stop", "-s", item.name],
          env: buildEnv(cfg),
          timeoutMs: 45_000,
        }).catch(() => {});
        await unassignFn(item.endpoint, cfg);
      } else {
        keptBurstLeases.push(lease);
      }
      continue;
    }

    if (!item.name.startsWith(sessionPrefix)) {
      continue;
    }

    const slotSuffix = item.name.slice(sessionPrefix.length);
    const slotNum = Number(slotSuffix);
    if (!Number.isInteger(slotNum) || slotNum < 1 || slotNum > targetCount || !isMatchingRegionEndpoint(item.endpoint, regionPrefix)) {
      console.error(
        `[colab-warm-pool] closing non-${regionPrefix} or out-of-range pool session '${item.name}' (${item.endpoint})...`,
      );
      await execCli({
        bin: cfg.colabBin,
        args: [...buildGlobalArgs(cfg), "stop", "-s", item.name],
        env: buildEnv(cfg),
        timeoutMs: 45_000,
      }).catch(() => {});
      await unassignFn(item.endpoint, cfg);
      continue;
    }

    const prevRec = priorByName.get(item.name);
    const curNow = now();
    if (!prevRec) {
      // Newly discovered matching warm session lacking bootstrap record -> bootstrap now
      const bootRes = await execInlinePythonOnSession(execCli, cfg, item.name, WARM_BOOTSTRAP_AND_IDLE_PY, 180_000);
      if (bootRes.exitCode !== 0 || !bootRes.stdout.includes("__MEV_WARM_BOOTSTRAP_JSON__=")) {
        console.error(`[colab-warm-pool] bootstrap failed on '${item.name}'; stopping unhealthy session...`);
        await execCli({
          bin: cfg.colabBin,
          args: [...buildGlobalArgs(cfg), "stop", "-s", item.name],
          env: buildEnv(cfg),
          timeoutMs: 45_000,
        }).catch(() => {});
        await unassignFn(item.endpoint, cfg);
        continue;
      }
      const metaJson = parseJsonMarker(bootRes.stdout, "__MEV_WARM_BOOTSTRAP_JSON__=");
      verifiedWarmBySlot.set(slotNum, {
        slot: slotNum,
        sessionName: item.name,
        endpoint: item.endpoint,
        hardware: "CPU-HM",
        shape: item.shape,
        regionPrefix,
        bootstrappedAtMs: curNow,
        lastHeartbeatAtMs: curNow,
        ...(typeof metaJson?.freeDiskGiB === "number" ? { freeDiskGiB: metaJson.freeDiskGiB } : {}),
      });
      continue;
    }

    if (curNow - prevRec.lastHeartbeatAtMs >= heartbeatIntervalMs) {
      // Never block or kill a session whose Jupyter kernel is actively executing a DQL stage!
      const busyCheck = await execCli({
        bin: "pgrep",
        args: ["-f", `colab.*exec.*${item.name}`],
        env: process.env,
        timeoutMs: 5_000,
      }).catch(() => ({ exitCode: 1, stdout: "", stderr: "", timedOut: false }));
      if (busyCheck.exitCode === 0 && busyCheck.stdout.trim().length > 0) {
        verifiedWarmBySlot.set(slotNum, {
          ...prevRec,
          endpoint: item.endpoint,
          lastHeartbeatAtMs: now(),
        });
        continue;
      }
      const hbRes = await execInlinePythonOnSession(execCli, cfg, item.name, WARM_HEARTBEAT_PY, 120_000);
      if (hbRes.timedOut) {
        // Kernel may just have started a heavy DuckDB stage; keep session alive for next tick
        verifiedWarmBySlot.set(slotNum, {
          ...prevRec,
          endpoint: item.endpoint,
          lastHeartbeatAtMs: now(),
        });
        continue;
      }
      if (hbRes.exitCode !== 0 || !hbRes.stdout.includes("__MEV_WARM_HEARTBEAT_JSON__=")) {
        console.error(`[colab-warm-pool] heartbeat failed on '${item.name}'; retiring slot ${slotNum} for replacement...`);
        await execCli({
          bin: cfg.colabBin,
          args: [...buildGlobalArgs(cfg), "stop", "-s", item.name],
          env: buildEnv(cfg),
          timeoutMs: 45_000,
        }).catch(() => {});
        await unassignFn(item.endpoint, cfg);
        continue;
      }
      const hbJson = parseJsonMarker(hbRes.stdout, "__MEV_WARM_HEARTBEAT_JSON__=");
      verifiedWarmBySlot.set(slotNum, {
        ...prevRec,
        endpoint: item.endpoint,
        lastHeartbeatAtMs: now(),
        ...(typeof hbJson?.freeDiskGiB === "number" ? { freeDiskGiB: hbJson.freeDiskGiB } : {}),
      });
    } else {
      verifiedWarmBySlot.set(slotNum, {
        ...prevRec,
        endpoint: item.endpoint,
      });
    }
  }

  // 4. Fill missing slots 1..targetCount if not currently inside rate-limit cooldown window.
  // If a previously live warm slot just dropped (e.g., 2/3 -> 1/3), clear any lingering
  // backoff from an unfillable higher slot (e.g., slot 3) so the dropped slot is replaced immediately.
  if (verifiedWarmBySlot.size < (prior?.sessions.length ?? 0)) {
    consecutiveFailures = 0;
    nextRetryNotBeforeMs = 0;
  }

  for (let slot = 1; slot <= targetCount; slot++) {
    if (signal?.aborted) break;
    if (verifiedWarmBySlot.has(slot)) continue;
    if (now() < nextRetryNotBeforeMs) {
      const remainSec = Math.ceil((nextRetryNotBeforeMs - now()) / 1000);
      console.error(
        `[colab-warm-pool] warm pool ${verifiedWarmBySlot.size}/${targetCount}; waiting ${remainSec}s in rate-limit backoff before grabbing slot ${slot}...`,
      );
      break;
    }

    const sessionName = `${sessionPrefix}${slot}`;
    let slotFilled = false;
    let throttled = false;

    for (let draw = 1; draw <= maxDrawsPerTick && !signal?.aborted; draw++) {
      const newRes = await execCli({
        bin: cfg.colabBin,
        args: [...buildGlobalArgs(cfg), "new", "-s", sessionName, "--high-mem"],
        env: { ...buildEnv(cfg), COLAB_CLI_ASSIGN_RETRIES: "0" },
        timeoutMs: 25_000,
      });

      if (newRes.exitCode !== 0) {
        const errSummary = summarizeColabCliError(newRes.stdout, newRes.stderr, newRes.exitCode);
        await cleanupFailedAttempt(execCli, unassignFn, cfg, sessionName);
        consecutiveFailures += 1;
        const waitMs = computeWarmPoolGrabBackoffMs(consecutiveFailures, baseBackoffMs, maxBackoffMs);
        nextRetryNotBeforeMs = now() + waitMs;
        const waitLabel = waitMs >= 60_000 ? `${Math.round(waitMs / 60_000)}m` : `${waitMs}ms`;
        console.error(
          `[colab-warm-pool] slot ${slot} ('${sessionName}') grab throttled/failed (#${consecutiveFailures}: ${errSummary}); backing off ${waitLabel}...`,
        );
        throttled = true;
        break;
      }

      const checkRes = await execCli({
        bin: cfg.colabBin,
        args: [...buildGlobalArgs(cfg), "sessions"],
        env: buildEnv(cfg),
        timeoutMs: 30_000,
      });
      const assigned = checkRes.exitCode === 0
        ? parseColabSessionsOutput(checkRes.stdout).find((a) => a.name === sessionName)
        : undefined;

      if (!assigned) {
        await cleanupFailedAttempt(execCli, unassignFn, cfg, sessionName);
        consecutiveFailures += 1;
        const waitMs = computeWarmPoolGrabBackoffMs(consecutiveFailures, baseBackoffMs, maxBackoffMs);
        nextRetryNotBeforeMs = now() + waitMs;
        throttled = true;
        break;
      }

      if (!isMatchingRegionEndpoint(assigned.endpoint, regionPrefix)) {
        console.error(
          `[colab-warm-pool] slot ${slot} drew non-${regionPrefix} endpoint '${assigned.endpoint}' (draw ${draw}/${maxDrawsPerTick}); closing immediately and redrawing...`,
        );
        await execCli({
          bin: cfg.colabBin,
          args: [...buildGlobalArgs(cfg), "stop", "-s", sessionName],
          env: buildEnv(cfg),
          timeoutMs: 45_000,
        }).catch(() => {});
        await unassignFn(assigned.endpoint, cfg);
        if (draw < maxDrawsPerTick && nonTargetRedrawPauseMs > 0) {
          await sleep(nonTargetRedrawPauseMs, signal);
        }
        continue;
      }

      // Matched `use4*` CPU-HM! Run bootstrap + minimal idle wait setup
      console.error(
        `[colab-warm-pool] slot ${slot} acquired us-east4 CPU-HM '${sessionName}' (${assigned.endpoint}); bootstrapping tools & /content/parquet-cache...`,
      );
      const bootRes = await execInlinePythonOnSession(execCli, cfg, sessionName, WARM_BOOTSTRAP_AND_IDLE_PY, 180_000);
      if (bootRes.exitCode !== 0 || !bootRes.stdout.includes("__MEV_WARM_BOOTSTRAP_JSON__=")) {
        console.error(
          `[colab-warm-pool] bootstrap failed on '${sessionName}' (${summarizeColabCliError(bootRes.stdout, bootRes.stderr, bootRes.exitCode)}); closing...`,
        );
        await execCli({
          bin: cfg.colabBin,
          args: [...buildGlobalArgs(cfg), "stop", "-s", sessionName],
          env: buildEnv(cfg),
          timeoutMs: 45_000,
        }).catch(() => {});
        await unassignFn(assigned.endpoint, cfg);
        consecutiveFailures += 1;
        nextRetryNotBeforeMs = now() + computeWarmPoolGrabBackoffMs(consecutiveFailures, baseBackoffMs, maxBackoffMs);
        throttled = true;
        break;
      }

      const bootMeta = parseJsonMarker(bootRes.stdout, "__MEV_WARM_BOOTSTRAP_JSON__=");
      const readyTs = now();
      consecutiveFailures = 0;
      nextRetryNotBeforeMs = 0;
      verifiedWarmBySlot.set(slot, {
        slot,
        sessionName,
        endpoint: assigned.endpoint,
        hardware: "CPU-HM",
        shape: assigned.shape,
        regionPrefix,
        bootstrappedAtMs: readyTs,
        lastHeartbeatAtMs: readyTs,
        ...(typeof bootMeta?.freeDiskGiB === "number" ? { freeDiskGiB: bootMeta.freeDiskGiB } : {}),
      });
      console.error(
        `[colab-warm-pool] slot ${slot}/${targetCount} READY: '${sessionName}' (${assigned.endpoint}, freeDisk=${String(bootMeta?.freeDiskGiB ?? "?")} GiB)`,
      );
      slotFilled = true;
      break;
    }

    if (throttled && !slotFilled) {
      break;
    }
  }

  const sessions: WarmPoolSessionRecord[] = [];
  const shouldPrewarmFullStore =
    options.prewarmFullStore ??
    (!options.transport && process.env.MEV_COLAB_WARM_PREWARM_FULL_STORE !== "0");
  const targetParquetStoreUri = options.parquetStoreUri ?? DEFAULT_PARQUET_STORE_URI;

  for (const s of [...verifiedWarmBySlot.values()].sort((a, b) => a.slot - b.slot)) {
    if (shouldPrewarmFullStore && !(s.prewarmStartedForUri === targetParquetStoreUri && s.prewarmComplete === true)) {
      const pw = await ensureSessionFullStorePrewarm(execCli, cfg, s.sessionName, targetParquetStoreUri);
      sessions.push({
        ...s,
        prewarmStartedForUri: targetParquetStoreUri,
        ...(pw.cached !== undefined ? { prewarmCachedShards: pw.cached } : {}),
        ...(pw.total !== undefined ? { prewarmTotalShards: pw.total } : {}),
        ...(pw.complete !== undefined ? { prewarmComplete: pw.complete } : {}),
      });
    } else {
      sessions.push(s);
    }
  }
  if (sessions.length === targetCount) {
    consecutiveFailures = 0;
    nextRetryNotBeforeMs = 0;
  }

  const nextState: WarmPoolStateFile = {
    schemaVersion: 1,
    updatedAtMs: now(),
    targetCount,
    minReadyToSkipGrab,
    regionPrefix,
    consecutiveRateLimitFailures: consecutiveFailures,
    nextRetryNotBeforeMs,
    sessions,
    ...(keptBurstLeases.length > 0 ? { burstLeases: keptBurstLeases } : {}),
  };
  await writeWarmPoolStateAtomic(statePath, nextState);
  return nextState;
}

async function cleanupFailedAttempt(
  execCli: (opts: {
    readonly bin: string;
    readonly args: readonly string[];
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
  }) => Promise<ColabCliExecResult>,
  unassignFn: (endpoint: string, cfg: ResolvedColabRunnerConfig) => Promise<void>,
  cfg: ResolvedColabRunnerConfig,
  sessionName: string,
): Promise<void> {
  const check = await execCli({
    bin: cfg.colabBin,
    args: [...buildGlobalArgs(cfg), "sessions"],
    env: buildEnv(cfg),
    timeoutMs: 20_000,
  }).catch(() => null);
  if (check && check.exitCode === 0) {
    for (const a of parseColabSessionsOutput(check.stdout)) {
      if (a.name === sessionName || a.name === "?") {
        await execCli({
          bin: cfg.colabBin,
          args: a.name === "?" ? [...buildGlobalArgs(cfg), "stop"] : [...buildGlobalArgs(cfg), "stop", "-s", a.name],
          env: buildEnv(cfg),
          timeoutMs: 30_000,
        }).catch(() => {});
        await unassignFn(a.endpoint, cfg);
      }
    }
  }
}

function parseJsonMarker(stdout: string, prefix: string): Record<string, unknown> | null {
  for (const line of stdout.split(/\r?\n/)) {
    const idx = line.indexOf(prefix);
    if (idx >= 0) {
      try {
        return JSON.parse(line.slice(idx + prefix.length)) as Record<string, unknown>;
      } catch {
        return null;
      }
    }
  }
  return null;
}

export async function stopAllWarmPoolSessions(options: WarmPoolManagerOptions = {}): Promise<number> {
  const cfg = resolveColabRunnerConfig(options.colabConfig);
  const execCli = options.transport ? options.transport.execCli.bind(options.transport) : defaultExecCli;
  const unassignFn = options.unassignEndpointFn ?? defaultUnassignEndpoint;
  const sessionPrefix = options.sessionPrefix ?? DEFAULT_WARM_POOL_SESSION_PREFIX;
  const statePath = resolveWarmPoolStatePath(options.stateFilePath);

  const listRes = await execCli({
    bin: cfg.colabBin,
    args: [...buildGlobalArgs(cfg), "sessions"],
    env: buildEnv(cfg),
    timeoutMs: 30_000,
  });
  let stopped = 0;
  if (listRes.exitCode === 0) {
    for (const a of parseColabSessionsOutput(listRes.stdout)) {
      if (a.name.startsWith(sessionPrefix) || a.name.startsWith("mev-burst-") || a.name === "?") {
        await execCli({
          bin: cfg.colabBin,
          args: a.name === "?" ? [...buildGlobalArgs(cfg), "stop"] : [...buildGlobalArgs(cfg), "stop", "-s", a.name],
          env: buildEnv(cfg),
          timeoutMs: 45_000,
        }).catch(() => {});
        await unassignFn(a.endpoint, cfg);
        stopped += 1;
      }
    }
  }
  const prior = readWarmPoolStateSync(statePath);
  await writeWarmPoolStateAtomic(statePath, {
    schemaVersion: 1,
    updatedAtMs: Date.now(),
    targetCount: prior?.targetCount ?? DEFAULT_WARM_POOL_TARGET_COUNT,
    minReadyToSkipGrab: prior?.minReadyToSkipGrab ?? DEFAULT_WARM_POOL_MIN_READY,
    regionPrefix: prior?.regionPrefix ?? DEFAULT_WARM_POOL_REGION_PREFIX,
    consecutiveRateLimitFailures: 0,
    nextRetryNotBeforeMs: 0,
    sessions: [],
  });
  return stopped;
}

export async function runWarmPoolDaemonLoop(
  options: WarmPoolManagerOptions = {},
  externalSignal?: AbortSignal,
): Promise<void> {
  const pollMs = options.pollIntervalMs ?? DEFAULT_WARM_POOL_POLL_MS;
  const sleep = options.sleepFn ?? defaultSleep;
  const now = options.nowFn ?? Date.now;
  const abortCtl = new AbortController();
  const onSig = () => abortCtl.abort();
  if (!externalSignal) {
    process.on("SIGINT", onSig);
    process.on("SIGTERM", onSig);
  } else {
    externalSignal.addEventListener("abort", onSig, { once: true });
  }

  try {
    while (!abortCtl.signal.aborted) {
      let sleepDurationMs = pollMs;
      try {
        const state = await reconcileWarmPoolOnce(options, abortCtl.signal);
        if (state.sessions.length < state.targetCount && state.nextRetryNotBeforeMs > now()) {
          sleepDurationMs = Math.max(1_000, Math.min(pollMs, state.nextRetryNotBeforeMs - now()));
        } else if (state.sessions.length < state.targetCount) {
          sleepDurationMs = Math.min(pollMs, 5_000);
        }
      } catch (err) {
        console.error(
          `[colab-warm-pool] daemon tick error: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      await sleep(sleepDurationMs, abortCtl.signal);
    }
  } finally {
    if (!externalSignal) {
      process.off("SIGINT", onSig);
      process.off("SIGTERM", onSig);
    }
  }
}

async function mainCli(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "state-file": { type: "string" },
      target: { type: "string" },
      "min-ready": { type: "string" },
      region: { type: "string" },
      "poll-sec": { type: "string" },
      auth: { type: "string" },
      config: { type: "string" },
      "colab-bin": { type: "string" },
    },
  });

  const cmd = positionals[0] ?? "status";
  const opts: WarmPoolManagerOptions = {
    ...(values["state-file"] ? { stateFilePath: values["state-file"] } : {}),
    ...(values.target ? { targetCount: Math.max(1, Number(values.target)) } : {}),
    ...(values["min-ready"] ? { minReadyToSkipGrab: Math.max(1, Number(values["min-ready"])) } : {}),
    ...(values.region ? { regionPrefix: values.region } : {}),
    ...(values["poll-sec"] ? { pollIntervalMs: Math.max(1, Number(values["poll-sec"])) * 1000 } : {}),
    colabConfig: {
      ...(values.auth === "adc" || values.auth === "oauth2" ? { authMode: values.auth } : {}),
      ...(values.config ? { configPath: values.config } : {}),
      ...(values["colab-bin"] ? { colabBin: values["colab-bin"] } : {}),
    },
  };

  if (cmd === "daemon") {
    console.error("[colab-warm-pool] starting standalone daily us-east4 CPU-HM warm-pool daemon...");
    await runWarmPoolDaemonLoop(opts);
    return;
  }
  if (cmd === "once") {
    const state = await reconcileWarmPoolOnce(opts);
    process.stdout.write(JSON.stringify(state, null, 2) + "\n");
    return;
  }
  if (cmd === "stop-all") {
    const stopped = await stopAllWarmPoolSessions(opts);
    process.stdout.write(JSON.stringify({ ok: true, stopped }, null, 2) + "\n");
    return;
  }
  if (cmd === "status") {
    const cfg = resolveColabRunnerConfig(opts.colabConfig);
    const live = await resolveReadyWarmPoolSessions({
      stateFilePath: opts.stateFilePath,
      minReady: opts.minReadyToSkipGrab,
      regionPrefix: opts.regionPrefix,
      cfg,
      execCli: defaultExecCli,
    });
    const saved = readWarmPoolStateSync(resolveWarmPoolStatePath(opts.stateFilePath));
    process.stdout.write(
      JSON.stringify(
        {
          readyCount: live.readySessions.length,
          minReadyToSkipGrab: live.minReady,
          sufficientToSkipGrab: live.sufficientToSkipGrab,
          readySessions: live.readySessions,
          savedState: saved,
        },
        null,
        2,
      ) + "\n",
    );
    return;
  }
  throw new Error(`Unknown colab-warm-pool subcommand '${cmd}' (expected: daemon | once | status | stop-all)`);
}

const isDirectEntry =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectEntry) {
  mainCli().catch((err) => {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exit(1);
  });
}
