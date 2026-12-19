import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { resolveReadyWarmPoolSessions } from "./colab-warm-pool.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const listenerDir = path.resolve(__dirname, "../..");
const workerScriptPath = path.join(__dirname, "parquet-trace-worker.mjs");
const livePhysicsPath = path.join(__dirname, "live-conversion-physics.mjs");
const physicalCorePath = path.join(__dirname, "physical-non-conversion-core.mjs");

export type ColabAuthMode = "adc" | "oauth2";

export interface ColabRunnerConfig {
  readonly colabBin?: string;
  readonly authMode?: ColabAuthMode;
  readonly adcFile?: string;
  readonly configPath?: string;
  readonly gpu?: "A100";
  readonly highMem?: boolean;
  readonly startScriptPath?: string;
  readonly stopScriptPath?: string;
  readonly warmPoolStatePath?: string;
  readonly minWarmPoolReady?: number;
  readonly warmPoolRescanIntervalMs?: number;
  readonly disableWarmPool?: boolean;
}

export interface ResolvedColabRunnerConfig {
  readonly colabBin: string;
  readonly authMode: ColabAuthMode;
  readonly adcFile?: string;
  readonly configPath?: string;
  readonly gpu: "A100";
  readonly highMem: boolean;
  readonly startScriptPath: string;
  readonly stopScriptPath: string;
  readonly warmPoolStatePath?: string;
  readonly minWarmPoolReady?: number;
  readonly warmPoolRescanIntervalMs?: number;
  readonly disableWarmPool?: boolean;
}

export interface ColabCliExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean;
}

export interface ColabCliTransport {
  execCli(options: {
    readonly bin: string;
    readonly args: readonly string[];
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
    readonly streamOutput?: boolean;
  }): Promise<ColabCliExecResult>;
  startSessionScript?(options: {
    readonly scriptPath: string;
    readonly args: readonly string[];
    readonly env?: NodeJS.ProcessEnv;
  }): Promise<ColabCliExecResult>;
  stopSessionScript?(options: {
    readonly scriptPath: string;
    readonly args: readonly string[];
    readonly env?: NodeJS.ProcessEnv;
  }): Promise<ColabCliExecResult>;
}

export interface ColabActiveSessionInfo {
  readonly name: string;
  readonly raw: string;
}

export interface ColabCliStatus {
  readonly ok: boolean;
  readonly authMode: ColabAuthMode;
  readonly colabBin: string;
  readonly email?: string;
  readonly scopes: readonly string[];
  readonly activeSessions: readonly ColabActiveSessionInfo[];
  readonly error?: string;
}

export interface ColabSessionReceipt {
  readonly sessionName: string;
  readonly gpu: "A100";
  readonly highMem: boolean;
  readonly terminated: boolean;
  readonly verifiedStopped: boolean;
  readonly stopMethod: "stop-colab-a100.sh" | "transport-stop";
  readonly verifiedStarted?: boolean;
  readonly startMethod?: "start-colab-a100.sh" | "transport-new";
  readonly reusedSession?: boolean;
  readonly hardwareInfo?: Record<string, unknown>;
}

export type ColabDqlJobPayload =
  | {
      readonly kind: "sql";
      readonly name: string;
      readonly shardUris: readonly string[];
      readonly fromBlock: number;
      readonly toBlock: number;
      readonly sql: string;
    }
  | {
      readonly kind: "worker-batches";
      readonly name: string;
      readonly workerInit: Record<string, unknown>;
      readonly tasks: readonly Record<string, unknown>[];
      readonly stageGroups?: ReadonlyArray<{
        readonly cacheKey: string;
        readonly tasks: readonly Record<string, unknown>[];
      }>;
      readonly stageBatchLimit?: number;
      readonly concurrency?: number;
    };

export interface ColabStageResultEnvelope {
  readonly ok: boolean;
  readonly hardware?: Record<string, unknown>;
  readonly rows?: readonly Record<string, unknown>[];
  readonly results?: readonly unknown[];
  readonly error?: string;
}

export class ColabAuthRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ColabAuthRequiredError";
  }
}

const REQUIRED_COLAB_SCOPES = [
  "https://www.googleapis.com/auth/colaboratory",
  "https://www.googleapis.com/auth/userinfo.email",
] as const;

const COLAB_ADC_LOGIN_GUIDE = [
  "Colab A100 user credentials are not configured or lack required Colab scopes. Run once:",
  "  gcloud auth application-default login --no-launch-browser \\",
  "    --scopes=openid,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/userinfo.email,https://www.googleapis.com/auth/colaboratory",
  "(or set MEV_COLAB_ADC_FILE=/path/to/colab_adc.json)",
].join("\n");

let testTransport: ColabCliTransport | null = null;

export function setColabCliTransportForTest(transport: ColabCliTransport | null): void {
  testTransport = transport;
}

function resolveDefaultColabBin(): string {
  if (process.env.MEV_COLAB_BIN) return process.env.MEV_COLAB_BIN;
  const userLocal = "/home/eunice/.local/bin/colab";
  if (fs.existsSync(userLocal)) return userLocal;
  return "colab";
}

export function resolveColabRunnerConfig(overrides: Partial<ColabRunnerConfig> = {}): ResolvedColabRunnerConfig {
  const authMode: ColabAuthMode =
    overrides.authMode ?? (process.env.MEV_COLAB_AUTH === "oauth2" ? "oauth2" : "adc");
  const adcFile = overrides.adcFile ?? process.env.MEV_COLAB_ADC_FILE;
  const configPath = overrides.configPath ?? process.env.MEV_COLAB_CONFIG;
  return {
    colabBin: overrides.colabBin ?? resolveDefaultColabBin(),
    authMode,
    ...(adcFile ? { adcFile } : {}),
    ...(configPath ? { configPath } : {}),
    gpu: (overrides.gpu ?? (process.env.MEV_COLAB_GPU as ColabRunnerConfig["gpu"] | undefined) ?? "A100"),
    highMem: overrides.highMem ?? true,
    startScriptPath: overrides.startScriptPath ?? path.resolve(listenerDir, "scripts/start-colab-a100.sh"),
    stopScriptPath: overrides.stopScriptPath ?? path.resolve(listenerDir, "scripts/stop-colab-a100.sh"),
    ...(overrides.warmPoolStatePath ? { warmPoolStatePath: overrides.warmPoolStatePath } : {}),
    ...(overrides.minWarmPoolReady !== undefined ? { minWarmPoolReady: overrides.minWarmPoolReady } : {}),
    ...(overrides.warmPoolRescanIntervalMs !== undefined
      ? { warmPoolRescanIntervalMs: overrides.warmPoolRescanIntervalMs }
      : {}),
    ...(overrides.disableWarmPool !== undefined ? { disableWarmPool: overrides.disableWarmPool } : {}),
  };
}

function buildGlobalColabArgs(cfg: ResolvedColabRunnerConfig): string[] {
  const args: string[] = [];
  if (cfg.configPath) {
    args.push("--config", cfg.configPath);
  }
  args.push("--auth", cfg.authMode);
  return args;
}

function buildColabEnv(cfg: ResolvedColabRunnerConfig): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (cfg.adcFile) {
    env.GOOGLE_APPLICATION_CREDENTIALS = cfg.adcFile;
  }
  return env;
}

function spawnCaptureProcess(options: {
  readonly bin: string;
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly streamOutput?: boolean;
}): Promise<ColabCliExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(options.bin, [...options.args], {
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const maxCap = 2 * 1024 * 1024;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 2000).unref();
      }, options.timeoutMs);
      timer.unref();
    }

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (options.streamOutput) process.stderr.write(chunk);
      if (stdout.length < maxCap) stdout += chunk;
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (options.streamOutput) process.stderr.write(chunk);
      if (stderr.length < maxCap) stderr += chunk;
    });

    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`Command ${options.bin} ${options.args.join(" ")} timed out after ${options.timeoutMs}ms`));
        return;
      }
      resolve({
        exitCode: code ?? (signal ? 128 : 1),
        stdout,
        stderr,
      });
    });
  });
}

const defaultColabTransport: ColabCliTransport = {
  execCli: (opts) => spawnCaptureProcess(opts),
  startSessionScript: (opts) =>
    spawnCaptureProcess({
      bin: "bash",
      args: [opts.scriptPath, ...opts.args],
      env: opts.env,
      timeoutMs: 360_000,
      streamOutput: true,
    }),
  stopSessionScript: (opts) =>
    spawnCaptureProcess({
      bin: "bash",
      args: [opts.scriptPath, ...opts.args],
      env: opts.env,
      timeoutMs: 90_000,
    }),
};

function activeTransport(): ColabCliTransport {
  return testTransport ?? defaultColabTransport;
}

function parseSessionLines(rawStdout: string): ColabActiveSessionInfo[] {
  const sessions: ColabActiveSessionInfo[] = [];
  for (const rawLine of rawStdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    const m = /^\[([^\]]+)\]\s+\S+\s+\|\s+Hardware:/.exec(trimmed);
    if (m?.[1]) {
      sessions.push({ name: m[1], raw: trimmed });
    }
  }
  return sessions;
}

export async function checkColabCliStatus(overrides: Partial<ColabRunnerConfig> = {}): Promise<ColabCliStatus> {
  const cfg = resolveColabRunnerConfig(overrides);
  const transport = activeTransport();
  const globalArgs = buildGlobalColabArgs(cfg);
  const env = buildColabEnv(cfg);

  let whoamiRes: ColabCliExecResult;
  try {
    whoamiRes = await transport.execCli({
      bin: cfg.colabBin,
      args: [...globalArgs, "whoami"],
      env,
      timeoutMs: 30_000,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      authMode: cfg.authMode,
      colabBin: cfg.colabBin,
      scopes: [],
      activeSessions: [],
      error: `Failed to execute '${cfg.colabBin}': ${msg}`,
    };
  }

  const emailMatch = /^Email:\s*(.+)$/m.exec(whoamiRes.stdout);
  const email = emailMatch?.[1]?.trim();
  const scopes: string[] = [];
  for (const m of whoamiRes.stdout.matchAll(/^\s*-\s+(\S+)$/gm)) {
    if (m[1]) scopes.push(m[1]);
  }

  const missingScopes = REQUIRED_COLAB_SCOPES.filter((s) => !scopes.includes(s));
  if (whoamiRes.exitCode !== 0 || missingScopes.length > 0) {
    const detail = (whoamiRes.stderr || whoamiRes.stdout).trim();
    const scopeMsg =
      whoamiRes.exitCode === 0 && missingScopes.length > 0
        ? `Missing required OAuth scopes: ${missingScopes.join(", ")}.`
        : detail || `colab whoami exited with code ${whoamiRes.exitCode}.`;
    return {
      ok: false,
      authMode: cfg.authMode,
      colabBin: cfg.colabBin,
      ...(email ? { email } : {}),
      scopes,
      activeSessions: [],
      error: `${scopeMsg}\n${COLAB_ADC_LOGIN_GUIDE}`,
    };
  }

  const sessionsRes = await transport.execCli({
    bin: cfg.colabBin,
    args: [...globalArgs, "sessions"],
    env,
    timeoutMs: 30_000,
  });
  if (sessionsRes.exitCode !== 0) {
    return {
      ok: false,
      authMode: cfg.authMode,
      colabBin: cfg.colabBin,
      ...(email ? { email } : {}),
      scopes,
      activeSessions: [],
      error: `colab sessions failed (${sessionsRes.exitCode}): ${(sessionsRes.stderr || sessionsRes.stdout).trim()}`,
    };
  }

  return {
    ok: true,
    authMode: cfg.authMode,
    colabBin: cfg.colabBin,
    ...(email ? { email } : {}),
    scopes,
    activeSessions: parseSessionLines(sessionsRes.stdout),
  };
}

export async function assertColabA100Ready(
  overrides: Partial<ColabRunnerConfig> = {},
): Promise<{ readonly email?: string; readonly activeSessions: readonly ColabActiveSessionInfo[] }> {
  const status = await checkColabCliStatus(overrides);
  if (!status.ok) {
    throw new ColabAuthRequiredError(status.error ?? COLAB_ADC_LOGIN_GUIDE);
  }
  return { email: status.email, activeSessions: status.activeSessions };
}

export async function startColabA100Session(options: {
  readonly sessionName?: string;
  readonly cleanStale?: boolean;
  readonly verify?: boolean;
  readonly config?: Partial<ColabRunnerConfig>;
} = {}): Promise<{
  readonly sessionName: string;
  readonly verified: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly method: "start-colab-a100.sh" | "transport-new";
}> {
  const cfg = resolveColabRunnerConfig(options.config);
  const transport = activeTransport();
  await assertColabA100Ready(cfg);

  const sessionName =
    options.sessionName ?? `mev-dql-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const cleanStale = options.cleanStale !== false;
  const verify = options.verify !== false;

  if (transport.startSessionScript) {
    const scriptArgs: string[] = [
      "--session",
      sessionName,
      "--gpu",
      cfg.gpu,
      cfg.highMem ? "--high-mem" : "--no-high-mem",
      cleanStale ? "--clean-stale" : "--no-clean-stale",
      verify ? "--verify" : "--no-verify",
      "--colab-bin",
      cfg.colabBin,
      "--auth",
      cfg.authMode,
    ];
    if (cfg.configPath) {
      scriptArgs.push("--config", cfg.configPath);
    }
    const res = await transport.startSessionScript({
      scriptPath: cfg.startScriptPath,
      args: scriptArgs,
      env: buildColabEnv(cfg),
    });
    assert.equal(
      res.exitCode,
      0,
      `start-colab-a100.sh failed (${res.exitCode}): ${(res.stderr || res.stdout).trim()}`,
    );
    return {
      sessionName,
      verified: verify,
      stdout: res.stdout,
      stderr: res.stderr,
      method: "start-colab-a100.sh",
    };
  }

  // Fallback when a unit test supplies a mock transport without startSessionScript
  const globalArgs = buildGlobalColabArgs(cfg);
  const env = buildColabEnv(cfg);
  const newRes = await transport.execCli({
    bin: cfg.colabBin,
    args: [
      ...globalArgs,
      "new",
      "-s",
      sessionName,
      "--gpu",
      cfg.gpu,
      ...(cfg.highMem ? ["--high-mem"] : []),
    ],
    env,
    timeoutMs: 120_000,
  });
  assert.equal(
    newRes.exitCode,
    0,
    `colab new failed (${newRes.exitCode}): ${(newRes.stderr || newRes.stdout).trim()}`,
  );
  return {
    sessionName,
    verified: verify,
    stdout: newRes.stdout,
    stderr: newRes.stderr,
    method: "transport-new",
  };
}

export async function stopColabA100Session(options: {
  readonly sessionName?: string;
  readonly all?: boolean;
  readonly verify?: boolean;
  readonly config?: Partial<ColabRunnerConfig>;
} = {}): Promise<{ readonly verified: boolean; readonly stdout: string; readonly stderr: string; readonly method: "stop-colab-a100.sh" | "transport-stop" }> {
  const cfg = resolveColabRunnerConfig(options.config);
  const transport = activeTransport();
  const verify = options.verify !== false;
  const scriptArgs: string[] = [];
  if (options.sessionName && !options.all) {
    scriptArgs.push("--session", options.sessionName);
  } else {
    scriptArgs.push("--all");
  }
  scriptArgs.push(verify ? "--verify" : "--no-verify");
  scriptArgs.push("--colab-bin", cfg.colabBin, "--auth", cfg.authMode);
  if (cfg.configPath) {
    scriptArgs.push("--config", cfg.configPath);
  }

  if (transport.stopSessionScript) {
    const res = await transport.stopSessionScript({
      scriptPath: cfg.stopScriptPath,
      args: scriptArgs,
      env: buildColabEnv(cfg),
    });
    assert.equal(
      res.exitCode,
      0,
      `stop-colab-a100.sh failed (${res.exitCode}): ${(res.stderr || res.stdout).trim()}`,
    );
    return {
      verified: verify,
      stdout: res.stdout,
      stderr: res.stderr,
      method: "stop-colab-a100.sh",
    };
  }

  // Fallback when a unit test supplies a mock transport without stopSessionScript
  const globalArgs = buildGlobalColabArgs(cfg);
  const env = buildColabEnv(cfg);
  const stopArgs = options.sessionName ? [...globalArgs, "stop", "-s", options.sessionName] : [...globalArgs, "stop"];
  const stopRes = await transport.execCli({ bin: cfg.colabBin, args: stopArgs, env, timeoutMs: 60_000 });
  assert.equal(
    stopRes.exitCode,
    0,
    `colab stop failed (${stopRes.exitCode}): ${(stopRes.stderr || stopRes.stdout).trim()}`,
  );
  if (verify && options.sessionName) {
    const sessRes = await transport.execCli({ bin: cfg.colabBin, args: [...globalArgs, "sessions"], env, timeoutMs: 30_000 });
    assert.equal(sessRes.exitCode, 0, "colab sessions verification failed after stop");
    const stillActive = parseSessionLines(sessRes.stdout).some((s) => s.name === options.sessionName);
    assert(!stillActive, `Colab session ${options.sessionName} still listed after stop`);
  }
  return {
    verified: verify,
    stdout: stopRes.stdout,
    stderr: stopRes.stderr,
    method: "transport-stop",
  };
}

const REMOTE_DQL_RUNNER_PY = `#!/usr/bin/env python3
import concurrent.futures
import gzip
import http.client
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import threading
import time
import traceback
import urllib.parse
import urllib.request
import zipfile

WORK_DIR = os.environ.get("MEV_COLAB_WORK_DIR", "/content/mev_dql_work")
OUT_GZ_ENV = os.environ.get("MEV_COLAB_OUT_GZ", "")
TOOLS_DIR = "/content/.mev-tools"
PARQUET_CACHE_DIR = os.environ.get("MEV_COLAB_PARQUET_CACHE_DIR", "/content/parquet-cache")
PARQUET_CACHE_ENABLED = os.environ.get("MEV_COLAB_PARQUET_CACHE", "1") != "0"
PARQUET_CACHE_MIN_FREE_BYTES = int(os.environ.get("MEV_COLAB_CACHE_MIN_FREE_GIB", "25")) * (1024 ** 3)
TOKEN_PATH = "/content/.mev_gcs_tok"
DUCKDB_URL = "https://install.duckdb.org/v2.0.1/duckdb-cli-linux-amd64.tar.gz"
NODE_URL = "https://nodejs.org/dist/v22.14.0/node-v22.14.0-linux-x64.tar.xz"
GCS_URI_RE = re.compile(r"gs://([^\\s'\\",;\\]]+\\.parquet)")
_tls_http = threading.local()

def _gcs_local_cache_path(uri):
    rest = uri[len("gs://"):]
    norm = os.path.normpath(rest).lstrip("/")
    if norm.startswith(".."):
        return None
    return os.path.join(PARQUET_CACHE_DIR, norm)

def _download_one_gcs_object(uri, dst_path, gcs_token):
    rest = uri[len("gs://"):]
    slash = rest.find("/")
    if slash <= 0:
        return False, 0
    bucket = rest[:slash]
    obj_name = rest[slash + 1:]
    req_path = f"/storage/v1/b/{urllib.parse.quote(bucket, safe='')}/o/{urllib.parse.quote(obj_name, safe='')}?alt=media"
    os.makedirs(os.path.dirname(dst_path), exist_ok=True)
    tmp_path = f"{dst_path}.tmp.{os.getpid()}.{threading.get_ident()}"
    for attempt in range(2):
        conn = getattr(_tls_http, "conn", None)
        try:
            if conn is None:
                conn = http.client.HTTPSConnection("storage.googleapis.com", timeout=60)
                _tls_http.conn = conn
            conn.request("GET", req_path, headers={"Authorization": f"Bearer {gcs_token}"})
            resp = conn.getresponse()
            if resp.status != 200:
                resp.read()
                if attempt == 0:
                    try:
                        conn.close()
                    except Exception:
                        pass
                    _tls_http.conn = None
                    continue
                return False, 0
            total = 0
            with open(tmp_path, "wb") as out_f:
                while True:
                    chunk = resp.read(1024 * 1024)
                    if not chunk:
                        break
                    out_f.write(chunk)
                    total += len(chunk)
            if total > 0:
                os.replace(tmp_path, dst_path)
                return True, total
        except Exception:
            try:
                if conn is not None:
                    conn.close()
            except Exception:
                pass
            _tls_http.conn = None
        finally:
            if os.path.exists(tmp_path):
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass
    return False, 0

def _evict_oldest_cached_parquet(target_free_bytes, protected_paths):
    candidates = []
    for root_dir, _dirs, files in os.walk(PARQUET_CACHE_DIR):
        for fname in files:
            if not fname.endswith(".parquet"):
                continue
            fp = os.path.join(root_dir, fname)
            if fp in protected_paths:
                continue
            try:
                st = os.stat(fp)
                candidates.append((st.st_mtime, st.st_size, fp))
            except OSError:
                pass
    candidates.sort(key=lambda x: x[0])
    evicted = 0
    try:
        cur_free = shutil.disk_usage(PARQUET_CACHE_DIR).free
    except Exception:
        return 0
    for _mtime, sz, fp in candidates:
        if cur_free >= target_free_bytes:
            break
        try:
            os.unlink(fp)
            cur_free += sz
            evicted += 1
        except OSError:
            pass
    return evicted

def stage_parquet_uris_to_local_cache(uris, gcs_token):
    if not PARQUET_CACHE_ENABLED or not uris:
        return {}
    unique_uris = sorted(set(u for u in uris if u.startswith("gs://") and u.endswith(".parquet")))
    if not unique_uris:
        return {}
    os.makedirs(PARQUET_CACHE_DIR, exist_ok=True)
    resolved = {}
    missing = []
    protected_paths = set()
    hits = 0
    for u in unique_uris:
        lp = _gcs_local_cache_path(u)
        if not lp:
            continue
        protected_paths.add(lp)
        if os.path.isfile(lp) and os.path.getsize(lp) > 0:
            try:
                os.utime(lp, None)
            except OSError:
                pass
            resolved[u] = lp
            hits += 1
        else:
            missing.append((u, lp))

    downloaded = 0
    dl_bytes = 0
    evicted = 0
    t0 = time.time()
    if missing and gcs_token:
        try:
            free_now = shutil.disk_usage(PARQUET_CACHE_DIR).free
        except Exception:
            free_now = 0
        headroom_target = PARQUET_CACHE_MIN_FREE_BYTES + 8 * (1024 ** 3)
        if free_now < PARQUET_CACHE_MIN_FREE_BYTES + 4 * (1024 ** 3):
            evicted = _evict_oldest_cached_parquet(headroom_target, protected_paths)
            try:
                free_now = shutil.disk_usage(PARQUET_CACHE_DIR).free
            except Exception:
                free_now = 0
        if free_now > PARQUET_CACHE_MIN_FREE_BYTES:
            budget_bytes = free_now - PARQUET_CACHE_MIN_FREE_BYTES
            budget_lock = threading.Lock()
            used_bytes = [0]

            def fetch_item(pair):
                u, lp = pair
                with budget_lock:
                    if used_bytes[0] >= budget_bytes:
                        return u, None, 0
                ok, nbytes = _download_one_gcs_object(u, lp, gcs_token)
                if not ok:
                    return u, None, 0
                with budget_lock:
                    used_bytes[0] += nbytes
                return u, lp, nbytes

            workers = min(24, len(missing))
            with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
                for u, lp, nbytes in pool.map(fetch_item, missing):
                    if lp:
                        resolved[u] = lp
                        downloaded += 1
                        dl_bytes += nbytes

    try:
        free_gib = round(shutil.disk_usage(PARQUET_CACHE_DIR).free / (1024 ** 3), 2)
    except Exception:
        free_gib = -1.0
    dt = max(0.001, time.time() - t0)
    print(
        f"[colab-a100] parquet-cache: hits={hits}/{len(unique_uris)} downloaded={downloaded} evicted={evicted} ({round(dl_bytes / (1024 * 1024), 1)} MiB in {round(dt, 2)}s) free={free_gib}GiB",
        flush=True,
    )
    return resolved

def read_and_unlink_token():
    if not os.path.exists(TOKEN_PATH):
        return ""
    try:
        with open(TOKEN_PATH, "r", encoding="utf-8") as f:
            return f.read().strip()
    finally:
        try:
            os.unlink(TOKEN_PATH)
        except OSError:
            pass

def collect_hw_info():
    hw = {
        "hostname": platform.node(),
        "cpus": os.cpu_count() or 2,
        "gpu": None,
        "ramGiB": None,
    }
    try:
        with open("/proc/meminfo", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("MemTotal:"):
                    kb = int(line.split()[1])
                    hw["ramGiB"] = round(kb / (1024 * 1024), 2)
                    break
    except Exception:
        pass
    try:
        if os.path.exists("/dev/nvidia0"):
            out = subprocess.check_output(
                ["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader"],
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=10,
            ).strip()
            if out:
                hw["gpu"] = out.splitlines()[0]
    except Exception:
        pass
    return hw

def ensure_duckdb():
    os.makedirs(TOOLS_DIR, exist_ok=True)
    cached = os.path.join(TOOLS_DIR, "duckdb", "duckdb")
    bin_path = cached if os.path.isfile(cached) else shutil.which("duckdb")
    if not bin_path:
        print("[colab-a100] bootstrapping DuckDB v2.0.1 CLI...", flush=True)
        ddir = os.path.join(TOOLS_DIR, "duckdb")
        os.makedirs(ddir, exist_ok=True)
        tgz = "/dev/shm/duckdb_cli.tar.gz"
        subprocess.run(["curl", "-fsSL", DUCKDB_URL, "-o", tgz], check=True)
        subprocess.run(["tar", "-xzf", tgz, "-C", ddir], check=True)
        os.unlink(tgz)
        os.chmod(cached, 0o755)
        bin_path = cached
    httpfs_sentinel = os.path.join(TOOLS_DIR, "duckdb", ".httpfs_ready")
    if not os.path.isfile(httpfs_sentinel):
        os.makedirs(os.path.dirname(httpfs_sentinel), exist_ok=True)
        subprocess.run(
            [bin_path, "-c", "INSTALL httpfs; LOAD httpfs;"],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
        )
        with open(httpfs_sentinel, "w", encoding="utf-8") as sf:
            sf.write("ok")
    return bin_path

def ensure_node():
    cached = os.path.join(TOOLS_DIR, "node", "bin", "node")
    if os.path.isfile(cached):
        return cached
    existing = shutil.which("node")
    if existing:
        try:
            ver = subprocess.check_output([existing, "-e", "console.log(process.versions.node.split('.')[0])"], text=True).strip()
            if int(ver) >= 20:
                return existing
        except Exception:
            pass
    print("[colab-a100] bootstrapping Node.js v22 LTS...", flush=True)
    ndir = os.path.join(TOOLS_DIR, "node")
    os.makedirs(TOOLS_DIR, exist_ok=True)
    txz = "/dev/shm/node.tar.xz"
    subprocess.run(["curl", "-fsSL", NODE_URL, "-o", txz], check=True)
    subprocess.run(["tar", "-xJf", txz, "-C", TOOLS_DIR], check=True)
    os.unlink(txz)
    extracted = os.path.join(TOOLS_DIR, "node-v22.14.0-linux-x64")
    if os.path.exists(ndir):
        shutil.rmtree(ndir)
    os.rename(extracted, ndir)
    return cached

def run_sql_stage(spec, gcs_token, duckdb_bin, hw):
    shards = spec["shardUris"]
    if not shards:
        return {"ok": True, "hardware": hw, "rows": []}
    user_sql = spec["sql"].strip().rstrip(";")
    all_uris = list(shards) + [m.group(0) for m in GCS_URI_RE.finditer(user_sql)]
    cached_map = stage_parquet_uris_to_local_cache(all_uris, gcs_token)
    effective_shards = [cached_map.get(u, u) for u in shards]
    if cached_map:
        user_sql = GCS_URI_RE.sub(lambda m: cached_map.get(m.group(0), m.group(0)), user_sql)
    needs_gcs = any(u.startswith("gs://") for u in effective_shards) or ("gs://" in user_sql)
    cpus = max(2, int(hw.get("cpus") or 4))
    shards_sql = "[" + ",".join("'" + u.replace("'", "''") + "'" for u in effective_shards) + "]"
    secret_stmt = (
        f"CREATE OR REPLACE SECRET gcs_tok (TYPE GCS, BEARER_TOKEN '{gcs_token.replace(chr(39), chr(39)*2)}');\\n"
        if (needs_gcs and gcs_token) else ""
    )
    httpfs_stmt = "LOAD httpfs;\\n" if needs_gcs else ""
    from_block = int(spec["fromBlock"])
    to_block = int(spec["toBlock"])
    full_sql = (
        f"{httpfs_stmt}"
        f"SET threads = {cpus};\\n"
        f"SET preserve_insertion_order = false;\\n"
        f"SET enable_external_file_cache = false;\\n"
        f"{secret_stmt}"
        f"CREATE OR REPLACE TEMP VIEW eth_mainnet_raw AS SELECT * FROM read_parquet({shards_sql});\\n"
        f"CREATE OR REPLACE TEMP VIEW eth_mainnet_raw_window AS SELECT * FROM eth_mainnet_raw WHERE block_number BETWEEN {from_block} AND {to_block};\\n"
        f"{user_sql};\\n"
    )
    print(f"[colab-a100] executing DuckDB SQL across {len(effective_shards)} shard(s) ({cpus} threads, local_cached={len(cached_map)})...", flush=True)
    proc = subprocess.run(
        [duckdb_bin, "-jsonlines"],
        input=full_sql,
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"DuckDB exited with {proc.returncode}: {proc.stderr.strip()}")
    rows = [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]
    print(f"[colab-a100] SQL complete: {len(rows)} row(s)", flush=True)
    return {"ok": True, "hardware": hw, "rows": rows}

def run_worker_batches_stage(spec, stage_idx, gcs_token, duckdb_bin, hw):
    stages = spec["stages"]
    stage = stages[stage_idx]
    all_stage_tasks = stage["tasks"]
    slice_lo_raw = os.environ.get("MEV_COLAB_TASK_START", "").strip()
    slice_hi_raw = os.environ.get("MEV_COLAB_TASK_END", "").strip()
    if slice_lo_raw != "" and slice_hi_raw != "":
        tasks = all_stage_tasks[int(slice_lo_raw):int(slice_hi_raw)]
        slice_tag = f"[{slice_lo_raw}:{slice_hi_raw}]"
    else:
        tasks = all_stage_tasks
        slice_tag = ""
    if not tasks:
        return {"ok": True, "hardware": hw, "results": []}
    task_uris = []
    for t in tasks:
        if isinstance(t, dict) and isinstance(t.get("duckdbSql"), str):
            for m in GCS_URI_RE.finditer(t["duckdbSql"]):
                task_uris.append(m.group(0))
    cached_map = stage_parquet_uris_to_local_cache(task_uris, gcs_token)
    if cached_map:
        rewritten_tasks = []
        for t in tasks:
            if isinstance(t, dict) and isinstance(t.get("duckdbSql"), str):
                sql_new = GCS_URI_RE.sub(lambda m: cached_map.get(m.group(0), m.group(0)), t["duckdbSql"])
                if "gs://" not in sql_new:
                    sql_new = sql_new.replace("LOAD httpfs;\\n", "").replace("/*__MEV_GCS_SECRET_LINE__*/", "")
                nt = dict(t)
                nt["duckdbSql"] = sql_new
                rewritten_tasks.append(nt)
            else:
                rewritten_tasks.append(t)
        tasks = rewritten_tasks
    node_bin = ensure_node()
    worker_js = os.path.join(WORK_DIR, "parquet-trace-worker.mjs")
    worker_init = spec.get("workerInit", {})
    cpus = max(2, int(hw.get("cpus") or 4))
    ram_gib = float(hw.get("ramGiB") or 50.0)
    conc_cfg = spec.get("concurrency")
    if conc_cfg:
        conc = min(len(tasks), max(1, int(conc_cfg)))
    elif ram_gib >= 140.0:
        conc = min(len(tasks), max(6, min(max(6, cpus // 3), 12)))
    elif ram_gib >= 100.0:
        conc = min(len(tasks), max(2, min(cpus, 6)))
    elif ram_gib >= 45.0:
        conc = min(len(tasks), max(1, min(cpus, 6)))
    else:
        conc = min(len(tasks), 2)
    duckdb_threads = 4 if (ram_gib >= 100.0 or (ram_gib >= 45.0 and conc <= 2)) else 2
    duckdb_mem_gb = max(6, int((ram_gib * 0.84) // max(1, conc)))
    child_env = os.environ.copy()
    child_env["DUCKDB_BIN"] = duckdb_bin
    child_env["MEV_DUCKDB_THREADS"] = str(duckdb_threads)
    child_env["MEV_DUCKDB_MEMORY_LIMIT"] = f"{duckdb_mem_gb}GB"
    child_env["NODE_OPTIONS"] = "--max-old-space-size=2560"
    if gcs_token:
        child_env["MEV_GCS_BEARER_TOKEN"] = gcs_token

    can_coalesce = all(
        isinstance(t, dict) and t.get("mode") in ("edges_and_census", "census_only")
        for t in tasks
    )
    target_workers = min(cpus, 6) if ram_gib >= 45.0 else 2
    if can_coalesce and not conc_cfg and len(tasks) < target_workers:
        expanded = []
        for t in tasks:
            sql_raw = str(t.get("duckdbSql", ""))
            idx_sel = sql_raw.find("SELECT\\n")
            if idx_sel > 0:
                pre = sql_raw[:idx_sel]
                stmts = [s.strip() for s in sql_raw[idx_sel:].split(";\\n") if s.strip()]
                if len(stmts) > 1:
                    step = max(1, (len(stmts) + target_workers - 1) // target_workers)
                    for k in range(0, len(stmts), step):
                        sub_t = dict(t)
                        sub_t["duckdbSql"] = pre + ";\\n".join(stmts[k:k + step]) + ";\\n"
                        expanded.append(sub_t)
                    continue
            expanded.append(t)
        if len(expanded) > len(tasks):
            tasks = expanded
            conc = min(len(tasks), target_workers)
            duckdb_threads = 2
            duckdb_mem_gb = max(6, int((ram_gib * 0.84) // max(1, conc)))
    worker_groups = [[] for _ in range(conc)]
    for i, t in enumerate(tasks):
        worker_groups[i % conc].append((i, t))
    worker_groups = [g for g in worker_groups if g]

    print(
        f"[colab-a100] stage={stage_idx + 1}/{len(stages)}{slice_tag} tasks={len(tasks)} workers={len(worker_groups)} duckdb_threads={duckdb_threads} duckdb_mem={duckdb_mem_gb}GB coalesce={can_coalesce}",
        flush=True,
    )

    def exec_group(g_idx, grp):
        tok_id = f"{os.getpid()}_{stage_idx}_g{g_idx}"
        task_path = f"/dev/shm/mev_task_{tok_id}.json"
        out_path = f"/dev/shm/mev_out_{tok_id}.json"
        grp_indices = [idx for idx, _ in grp]
        grp_tasks = [t for _, t in grp]
        try:
            spec_obj = {
                "duckdbBin": duckdb_bin,
                "workerInit": worker_init,
                "tasks": grp_tasks,
            }
            if can_coalesce and len(grp_tasks) > 1:
                spec_obj["coalesceEdgesAndCensus"] = True
            with open(task_path, "w", encoding="utf-8") as f:
                json.dump(spec_obj, f)
            last_err = None
            for attempt in range(2):
                try:
                    os.unlink(out_path)
                except OSError:
                    pass
                p = subprocess.run(
                    [node_bin, worker_js, "--task-file", task_path, "--out-file", out_path],
                    env=child_env,
                    capture_output=True,
                    text=True,
                )
                if p.returncode == 0:
                    with open(out_path, "r", encoding="utf-8") as f:
                        payload = json.load(f)
                    return grp_indices, payload["results"]
                last_err = f"Worker group {g_idx} failed (attempt {attempt + 1}/2, exit={p.returncode}): {p.stderr.strip() or p.stdout.strip()}"
                if attempt == 0:
                    print(f"[colab-a100] retrying group {g_idx}: {last_err[:300]}", flush=True)
                    time.sleep(2.0)
            raise RuntimeError(last_err)
        finally:
            for p in (task_path, out_path):
                try:
                    os.unlink(p)
                except OSError:
                    pass

    done_tasks = 0
    if can_coalesce:
        coalesced_results = [None] * len(worker_groups)
        with concurrent.futures.ThreadPoolExecutor(max_workers=len(worker_groups)) as pool:
            futs = {pool.submit(exec_group, g_idx, grp): g_idx for g_idx, grp in enumerate(worker_groups)}
            for fut in concurrent.futures.as_completed(futs):
                g_idx = futs[fut]
                grp_indices, grp_res = fut.result()
                coalesced_results[g_idx] = grp_res
                done_tasks += len(grp_indices)
                print(f"[colab-a100] stage={stage_idx + 1}/{len(stages)}{slice_tag} progress={done_tasks}/{len(tasks)}", flush=True)
        flat_results = []
        for grp_res in coalesced_results:
            if grp_res:
                flat_results.extend(grp_res)
        return {"ok": True, "hardware": hw, "results": flat_results}

    results = [None] * len(tasks)
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(worker_groups)) as pool:
        futs = [pool.submit(exec_group, g_idx, grp) for g_idx, grp in enumerate(worker_groups)]
        for fut in concurrent.futures.as_completed(futs):
            grp_indices, grp_res = fut.result()
            for orig_idx, r in zip(grp_indices, grp_res):
                results[orig_idx] = r
            done_tasks += len(grp_indices)
            print(f"[colab-a100] stage={stage_idx + 1}/{len(stages)}{slice_tag} progress={done_tasks}/{len(tasks)}", flush=True)

    return {"ok": True, "hardware": hw, "results": results}

def write_fast_json_gz(out_gz, obj):
    raw_bytes = json.dumps(obj).encode("utf-8")
    comp_bin = shutil.which("pigz") or shutil.which("gzip")
    if comp_bin:
        with open(out_gz, "wb") as out_f:
            proc = subprocess.run([comp_bin, "-1", "-c"], input=raw_bytes, stdout=out_f, stderr=subprocess.PIPE)
            if proc.returncode == 0:
                return
    with gzip.open(out_gz, "wb", compresslevel=1) as gz:
        gz.write(raw_bytes)

def main():
    stage_idx = int(os.environ.get("MEV_COLAB_STAGE_IDX", "0"))
    out_gz = OUT_GZ_ENV or f"/content/mev_dql_result_stage_{stage_idx}.json.gz"
    gcs_token = read_and_unlink_token()
    hw = collect_hw_info()
    print(f"[colab-a100] host hw: gpu={hw.get('gpu')} cpus={hw.get('cpus')} ramGiB={hw.get('ramGiB')}", flush=True)
    try:
        with open(os.path.join(WORK_DIR, "job-spec.json"), "r", encoding="utf-8") as f:
            spec = json.load(f)
        duckdb_bin = ensure_duckdb()
        if spec["kind"] == "sql":
            envelope = run_sql_stage(spec, gcs_token, duckdb_bin, hw)
        elif spec["kind"] == "worker-batches":
            envelope = run_worker_batches_stage(spec, stage_idx, gcs_token, duckdb_bin, hw)
        else:
            raise ValueError(f"Unknown job kind: {spec['kind']}")
        write_fast_json_gz(out_gz, envelope)
        print(f"__MEV_COLAB_EXIT__=0 stage={stage_idx}", flush=True)
    except Exception:
        tb = traceback.format_exc()
        try:
            write_fast_json_gz(out_gz, {"ok": False, "hardware": hw, "error": tb})
        except Exception:
            pass
        print(tb, file=sys.stderr, flush=True)
        print(f"__MEV_COLAB_EXIT__=1 stage={stage_idx}", file=sys.stderr, flush=True)

if __name__ == "__main__":
    main()
`;

function buildStageLauncherPython(
  jobTag: string,
  stageIdx: number,
  stageCount: number,
  outSuffix = `${stageIdx}`,
  taskSlice?: { readonly start: number; readonly end: number },
  cleanupAfter = false,
): string {
  return [
    "import glob, os, runpy, shutil, tarfile, time",
    `JOB_TAG = '${jobTag}'`,
    `STAGE_IDX = ${stageIdx}`,
    `STAGE_COUNT = ${stageCount}`,
    "now_ts = time.time()",
    "for old_p in glob.glob('/content/mev_dql_result_*.json.gz') + glob.glob('/content/mev_dql_job_*.tar.gz'):",
    "    try:",
    "        if JOB_TAG not in old_p and now_ts - os.path.getmtime(old_p) > 1800:",
    "            os.unlink(old_p)",
    "    except OSError:",
    "        pass",
    "for old_d in glob.glob('/content/mev_dql_work_*'):",
    "    try:",
    "        if JOB_TAG not in old_d and now_ts - os.path.getmtime(old_d) > 3600:",
    "            shutil.rmtree(old_d, ignore_errors=True)",
    "    except OSError:",
    "        pass",
    "TAR_PATH = f'/content/mev_dql_job_{JOB_TAG}.tar.gz'",
    "WORK_DIR = f'/content/mev_dql_work_{JOB_TAG}'",
    `OUT_GZ = '/content/mev_dql_result_${jobTag}_stage_${outSuffix}.json.gz'`,
    "if not os.path.exists(os.path.join(WORK_DIR, 'remote_dql_runner.py')):",
    "    os.makedirs(WORK_DIR, exist_ok=True)",
    "    with tarfile.open(TAR_PATH, 'r:gz') as tf:",
    "        tf.extractall(WORK_DIR)",
    "os.environ['MEV_COLAB_WORK_DIR'] = WORK_DIR",
    "os.environ['MEV_COLAB_OUT_GZ'] = OUT_GZ",
    "os.environ['MEV_COLAB_STAGE_IDX'] = str(STAGE_IDX)",
    taskSlice ? `os.environ['MEV_COLAB_TASK_START'] = '${taskSlice.start}'` : "os.environ.pop('MEV_COLAB_TASK_START', None)",
    taskSlice ? `os.environ['MEV_COLAB_TASK_END'] = '${taskSlice.end}'` : "os.environ.pop('MEV_COLAB_TASK_END', None)",
    "try:",
    "    runpy.run_path(os.path.join(WORK_DIR, 'remote_dql_runner.py'), run_name='__main__')",
    "finally:",
    cleanupAfter ? "    shutil.rmtree(WORK_DIR, ignore_errors=True)" : "    pass",
    cleanupAfter ? "    try:\n        os.unlink(TAR_PATH)\n    except OSError:\n        pass" : "",
    "",
  ].join("\n");
}

function writePrivateSecretTempFile(secretValue: string): string {
  const dirCandidates = ["/dev/shm", os.tmpdir()];
  for (const baseDir of dirCandidates) {
    try {
      if (!fs.existsSync(baseDir)) continue;
      const p = path.join(baseDir, `.mev-gcs-tok-${process.pid}-${randomBytes(6).toString("hex")}`);
      fs.writeFileSync(p, secretValue, { mode: 0o600, flag: "wx" });
      return p;
    } catch {
      // Fallback to os.tmpdir()
    }
  }
  const fallback = path.join(os.tmpdir(), `.mev-gcs-tok-${process.pid}-${randomBytes(6).toString("hex")}`);
  fs.writeFileSync(fallback, secretValue, { mode: 0o600, flag: "wx" });
  return fallback;
}

export interface ColabAutoSessionController {
  getSessionReceipt(): ColabSessionReceipt | undefined;
}

interface AutoSessionState {
  cfg: ResolvedColabRunnerConfig;
  readonly sessionName: string;
  readonly extraSessions: string[];
  warmPoolSessionUsed?: string;
  sessionStarting: boolean;
  sessionAllocated: boolean;
  signalCleanupTriggered: boolean;
  verifiedStarted: boolean;
  startMethod?: "start-colab-a100.sh" | "transport-new";
  hardwareInfo?: Record<string, unknown>;
  stopReceipt?: { verified: boolean; method: "stop-colab-a100.sh" | "transport-stop" };
  jobCount: number;
  queue: Promise<void>;
  signalsInstalled: boolean;
  readonly localWorkDirs: Set<string>;
  onSigInt?: () => void;
  onSigTerm?: () => void;
  onSigHup?: () => void;
}

const colabSessionStorage = new AsyncLocalStorage<AutoSessionState>();

function buildAutoSessionReceipt(state: AutoSessionState): ColabSessionReceipt | undefined {
  if (!state.sessionAllocated) {
    if (state.warmPoolSessionUsed) {
      return {
        sessionName: state.warmPoolSessionUsed,
        gpu: state.cfg.gpu,
        highMem: true,
        terminated: false,
        verifiedStopped: false,
        stopMethod: "stop-colab-a100.sh",
        verifiedStarted: true,
        reusedSession: true,
        ...(state.hardwareInfo ? { hardwareInfo: state.hardwareInfo } : {}),
      };
    }
    return undefined;
  }
  const transport = activeTransport();
  return {
    sessionName: state.sessionName,
    gpu: state.cfg.gpu,
    highMem: state.cfg.highMem,
    terminated: state.stopReceipt !== undefined,
    verifiedStopped: state.stopReceipt?.verified ?? false,
    stopMethod:
      state.stopReceipt?.method ??
      (transport.stopSessionScript ? "stop-colab-a100.sh" : "transport-stop"),
    verifiedStarted: state.verifiedStarted,
    ...(state.startMethod ? { startMethod: state.startMethod } : {}),
    reusedSession: state.jobCount > 1,
    ...(state.hardwareInfo ? { hardwareInfo: state.hardwareInfo } : {}),
  };
}

function installSignalHandlers(state: AutoSessionState): void {
  if (state.signalsInstalled) return;
  const syncStopOnSignal = (sig: NodeJS.Signals) => {
    if (state.signalCleanupTriggered) return;
    state.signalCleanupTriggered = true;
    if ((state.sessionAllocated || state.sessionStarting || state.extraSessions.length > 0) && !testTransport) {
      const toStop = [
        ...(state.sessionAllocated || state.sessionStarting ? [state.sessionName] : []),
        ...state.extraSessions,
      ];
      for (const targetSession of toStop) {
        try {
          const args = [
            state.cfg.stopScriptPath,
            "--session",
            targetSession,
            "--verify",
            "--colab-bin",
            state.cfg.colabBin,
            "--auth",
            state.cfg.authMode,
            ...(state.cfg.configPath ? ["--config", state.cfg.configPath] : []),
          ];
          execFileSync("bash", args, {
            env: buildColabEnv(state.cfg),
            stdio: "inherit",
            timeout: 90_000,
          });
        } catch {
          // Best-effort cleanup on termination signal
        }
      }
    }
    for (const dir of state.localWorkDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    process.exit(sig === "SIGINT" ? 130 : sig === "SIGTERM" ? 143 : 129);
  };

  state.onSigInt = () => syncStopOnSignal("SIGINT");
  state.onSigTerm = () => syncStopOnSignal("SIGTERM");
  state.onSigHup = () => syncStopOnSignal("SIGHUP");
  process.on("SIGINT", state.onSigInt);
  process.on("SIGTERM", state.onSigTerm);
  process.on("SIGHUP", state.onSigHup);
  state.signalsInstalled = true;
}

function removeSignalHandlers(state: AutoSessionState): void {
  if (!state.signalsInstalled) return;
  if (state.onSigInt) process.off("SIGINT", state.onSigInt);
  if (state.onSigTerm) process.off("SIGTERM", state.onSigTerm);
  if (state.onSigHup) process.off("SIGHUP", state.onSigHup);
  state.signalsInstalled = false;
}

function runExclusiveOnSession<T>(state: AutoSessionState, fn: () => Promise<T>): Promise<T> {
  const next = state.queue.then(fn, fn);
  state.queue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function ensureAutoSessionStarted(
  state: AutoSessionState,
  overrideConfig?: Partial<ColabRunnerConfig>,
): Promise<void> {
  if (state.sessionAllocated) return;
  if (overrideConfig) {
    state.cfg = resolveColabRunnerConfig({ ...state.cfg, ...overrideConfig });
  }
  installSignalHandlers(state);
  state.sessionStarting = true;
  const baseBackoffEnv = Number(process.env.MEV_COLAB_REPLENISH_BASE_DELAY_MS ?? "");
  const baseDelayMs = Number.isFinite(baseBackoffEnv) && baseBackoffEnv > 0 ? baseBackoffEnv : 60_000;
  try {
    let failures = 0;
    for (;;) {
      try {
        console.error(`[colab-a100] auto-starting A100 High-RAM session '${state.sessionName}'...`);
        const startRes = await startColabA100Session({
          sessionName: state.sessionName,
          cleanStale: failures === 0,
          verify: true,
          config: state.cfg,
        });
        state.sessionAllocated = true;
        state.verifiedStarted = startRes.verified;
        state.startMethod = startRes.method;
        return;
      } catch (err) {
        if (testTransport || err instanceof ColabAuthRequiredError || failures >= 6) {
          throw err;
        }
        failures += 1;
        const waitMs = computeColabReplenishBackoffMs(failures, baseDelayMs);
        const waitLabel = baseDelayMs === 60_000 ? `${Math.round(waitMs / 60_000)}m` : `${waitMs}ms`;
        const firstLine = (err instanceof Error ? err.message : String(err)).split(/\r?\n/)[0] ?? "throttled";
        console.error(
          `[colab-a100] primary session '${state.sessionName}' throttled (${firstLine}); rate-limit backoff ${waitLabel} before retry #${failures + 1}...`,
        );
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
  } finally {
    state.sessionStarting = false;
  }
}

/**
 * Compute progressive backoff delay for Colab runtime machine replenishment when
 * session creation is rate-limited/throttled: 1m -> 2m -> 3m -> 4m -> 5m -> every 5m.
 */
export function computeColabReplenishBackoffMs(
  consecutiveFailures: number,
  baseDelayMs = 60_000,
): number {
  const step = Math.max(1, Math.min(5, Math.floor(consecutiveFailures)));
  return step * Math.max(1, baseDelayMs);
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function ensureSessionPoolSize(
  state: AutoSessionState,
  desiredSessions: number,
  overrideConfig?: Partial<ColabRunnerConfig>,
): Promise<{ readonly throttled: boolean }> {
  await ensureAutoSessionStarted(state, overrideConfig);
  let throttled = false;
  while (1 + state.extraSessions.length < desiredSessions) {
    const slotIdx = 1 + state.extraSessions.length;
    const extraName = `mev-dql-${Date.now().toString(36)}-p${slotIdx}-${randomBytes(2).toString("hex")}`;
    console.error(
      `[colab-a100] auto-expanding session pool [${slotIdx + 1}/${desiredSessions}] '${extraName}' (A100 -> TPU -> L4 -> CPU-HM)...`,
    );
    try {
      await startColabA100Session({
        sessionName: extraName,
        cleanStale: false,
        verify: true,
        config: state.cfg,
      });
      state.extraSessions.push(extraName);
    } catch (err) {
      throttled = true;
      const firstLine = (err instanceof Error ? err.message : String(err)).split(/\r?\n/)[0] ?? "allocation refused";
      console.error(
        `[colab-a100] session pool reached account/capacity limit at ${1 + state.extraSessions.length}/${desiredSessions} active session(s) (${firstLine})`,
      );
      break;
    }
  }
  return { throttled };
}

export async function withColabA100AutoSession<T>(
  fn: (controller: ColabAutoSessionController) => Promise<T>,
  config?: Partial<ColabRunnerConfig>,
): Promise<{ readonly result: T; readonly colabSession?: ColabSessionReceipt }> {
  const existing = colabSessionStorage.getStore();
  if (existing) {
    const controller: ColabAutoSessionController = {
      getSessionReceipt: () => buildAutoSessionReceipt(existing),
    };
    const result = await fn(controller);
    return {
      result,
      colabSession: buildAutoSessionReceipt(existing),
    };
  }

  const state: AutoSessionState = {
    cfg: resolveColabRunnerConfig(config),
    sessionName: `mev-dql-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`,
    extraSessions: [],
    sessionStarting: false,
    sessionAllocated: false,
    signalCleanupTriggered: false,
    verifiedStarted: false,
    jobCount: 0,
    queue: Promise.resolve(),
    signalsInstalled: false,
    localWorkDirs: new Set<string>(),
  };

  const controller: ColabAutoSessionController = {
    getSessionReceipt: () => buildAutoSessionReceipt(state),
  };

  let primaryError: unknown = null;
  let hasPrimaryError = false;
  let result!: T;

  try {
    result = await colabSessionStorage.run(state, () => fn(controller));
  } catch (err) {
    primaryError = err;
    hasPrimaryError = true;
  } finally {
    removeSignalHandlers(state);
    if (!state.signalCleanupTriggered) {
      for (const extraName of [...state.extraSessions].reverse()) {
        try {
          const extraStop = await stopColabA100Session({
            sessionName: extraName,
            verify: true,
            config: state.cfg,
          });
          console.error(
            `[colab-a100] auto-stopped pool session '${extraName}'${hasPrimaryError ? " after error" : ""} (verified=${extraStop.verified})`,
          );
        } catch (stopErr) {
          console.error(
            `[colab-a100] ERROR during teardown of pool session '${extraName}': ${stopErr instanceof Error ? stopErr.message : String(stopErr)}`,
          );
        }
      }
      state.extraSessions.length = 0;
    }
    if (state.sessionAllocated && !state.signalCleanupTriggered) {
      if (hasPrimaryError) {
        try {
          state.stopReceipt = await stopColabA100Session({
            sessionName: state.sessionName,
            verify: true,
            config: state.cfg,
          });
          console.error(
            `[colab-a100] auto-stopped session '${state.sessionName}' after error (verified=${state.stopReceipt.verified})`,
          );
        } catch (stopErr) {
          console.error(
            `[colab-a100] ERROR during teardown of session '${state.sessionName}': ${stopErr instanceof Error ? stopErr.message : String(stopErr)}`,
          );
        }
      } else {
        state.stopReceipt = await stopColabA100Session({
          sessionName: state.sessionName,
          verify: true,
          config: state.cfg,
        });
        console.error(
          `[colab-a100] auto-stopped session '${state.sessionName}' (verified=${state.stopReceipt.verified})`,
        );
      }
    }
  }

  if (hasPrimaryError) {
    throw primaryError;
  }

  return {
    result,
    colabSession: buildAutoSessionReceipt(state),
  };
}

async function executeDqlJobOnActiveState(
  state: AutoSessionState,
  options: {
    readonly payload: ColabDqlJobPayload;
    readonly getGcsToken: (forceRefresh: boolean) => string;
    readonly config?: Partial<ColabRunnerConfig>;
    readonly onStageResult?: (stageIdx: number, envelope: ColabStageResultEnvelope) => void;
  },
): Promise<{
  readonly stages: readonly ColabStageResultEnvelope[];
  readonly colabSession: ColabSessionReceipt;
  readonly elapsedMs: number;
}> {
  const t0 = Date.now();
  return runExclusiveOnSession(state, async () => {
    if (options.config) {
      state.cfg = resolveColabRunnerConfig({ ...state.cfg, ...options.config });
    }
    if (testTransport && !state.cfg.warmPoolStatePath && process.env.MEV_COLAB_WARM_POOL_STATE_FILE === undefined) {
      await ensureAutoSessionStarted(state, options.config);
    }
    const cfg = state.cfg;
    const transport = activeTransport();
    const globalArgs = buildGlobalColabArgs(cfg);
    const env = buildColabEnv(cfg);

    const jobTag = `${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
    const localWorkDir = await fsp.mkdtemp(path.join(os.tmpdir(), "mev-colab-job-"));
    state.localWorkDirs.add(localWorkDir);

    const bundleDir = path.join(localWorkDir, "bundle");
    await fsp.mkdir(bundleDir, { recursive: true, mode: 0o700 });

    let stageCount = 1;
    let jobSpecForTar: Record<string, unknown>;
    const explicitStageGroups =
      options.payload.kind === "worker-batches" ? options.payload.stageGroups : undefined;
    if (options.payload.kind === "sql") {
      jobSpecForTar = {
        kind: "sql",
        name: options.payload.name,
        shardUris: options.payload.shardUris,
        fromBlock: options.payload.fromBlock,
        toBlock: options.payload.toBlock,
        sql: options.payload.sql,
      };
    } else {
      const stages: Array<{ tasks: readonly Record<string, unknown>[] }> = [];
      if (explicitStageGroups && explicitStageGroups.length > 0) {
        for (const grp of explicitStageGroups) {
          stages.push({ tasks: grp.tasks });
        }
      } else {
        const stageLimit = Math.max(1, options.payload.stageBatchLimit ?? 16);
        for (let i = 0; i < options.payload.tasks.length; i += stageLimit) {
          stages.push({ tasks: options.payload.tasks.slice(i, i + stageLimit) });
        }
      }
      if (stages.length === 0) stages.push({ tasks: [] });
      stageCount = stages.length;
      jobSpecForTar = {
        kind: "worker-batches",
        name: options.payload.name,
        workerInit: options.payload.workerInit,
        stages,
        ...(options.payload.concurrency !== undefined ? { concurrency: options.payload.concurrency } : {}),
      };
    }

    const specJson = JSON.stringify(jobSpecForTar);
    const [workerBytes, livePhysicsBytes, physicalBytes] = await Promise.all([
      fsp.readFile(workerScriptPath),
      fsp.readFile(livePhysicsPath),
      fsp.readFile(physicalCorePath),
    ]);
    const workerFilesSha = createHash("sha256")
      .update(workerBytes)
      .update("\0")
      .update(livePhysicsBytes)
      .update("\0")
      .update(physicalBytes)
      .digest("hex");
    const stageCacheHash = createHash("sha256")
      .update(specJson)
      .update("\0")
      .update(workerFilesSha)
      .digest("hex")
      .slice(0, 24);
    const cacheBaseDir = process.env.MEV_COLAB_STAGE_CACHE_DIR?.trim() || null;
    const stageCacheRoot = cacheBaseDir ? path.join(cacheBaseDir, stageCacheHash) : null;
    const segmentStageCacheRoot =
      cacheBaseDir && explicitStageGroups && explicitStageGroups.length > 0
        ? path.join(cacheBaseDir, "segments")
        : null;
    const workerInitJsonForCache =
      segmentStageCacheRoot && options.payload.kind === "worker-batches"
        ? JSON.stringify(options.payload.workerInit)
        : "";
    const perStageCacheStem: Array<string | null> = Array.from({ length: stageCount }, (_, idx) => {
      const grp = explicitStageGroups?.[idx];
      if (!segmentStageCacheRoot || !grp?.cacheKey) return null;
      const digest = createHash("sha256")
        .update(grp.cacheKey)
        .update("\0")
        .update(workerFilesSha)
        .update("\0")
        .update(workerInitJsonForCache)
        .update("\0")
        .update(JSON.stringify(grp.tasks))
        .digest("hex")
        .slice(0, 28);
      const safePrefix = grp.cacheKey.replace(/[^a-zA-Z0-9._/-]+/g, "_").replace(/^\/+|\/+$/g, "");
      return path.join(segmentStageCacheRoot, `${safePrefix}_${digest}`);
    });
    const resolveStageGzPath = (idx: number, sliceTag?: string): string | null => {
      const stem = perStageCacheStem[idx];
      if (stem) {
        return sliceTag ? `${stem}_${sliceTag}.json.gz` : `${stem}.json.gz`;
      }
      if (!stageCacheRoot) return null;
      return sliceTag
        ? path.join(stageCacheRoot, `stage_${idx}_${sliceTag}.json.gz`)
        : path.join(stageCacheRoot, `stage_${idx}.json.gz`);
    };
    const resolveUnitGzPath = (unit: { readonly stageIdx: number; readonly unitKey: string; readonly taskSlice?: { readonly start: number; readonly end: number } }): string | null => {
      if (unit.taskSlice) {
        return resolveStageGzPath(unit.stageIdx, `s${unit.taskSlice.start}_${unit.taskSlice.end}`);
      }
      return resolveStageGzPath(unit.stageIdx);
    };
    let fallbackStageCacheRoot: string | null = null;
    if (cacheBaseDir && process.env.MEV_COLAB_FALLBACK_CACHE_MAP) {
      for (const pair of process.env.MEV_COLAB_FALLBACK_CACHE_MAP.split(";")) {
        const eqIdx = pair.indexOf("=");
        if (eqIdx > 0 && pair.slice(0, eqIdx).trim() === options.payload.name) {
          const candidateDir = path.join(cacheBaseDir, pair.slice(eqIdx + 1).trim());
          if (fs.existsSync(candidateDir)) fallbackStageCacheRoot = candidateDir;
        }
      }
    }
    if (segmentStageCacheRoot) {
      await fsp.mkdir(segmentStageCacheRoot, { recursive: true });
      for (const stem of perStageCacheStem) {
        if (stem) await fsp.mkdir(path.dirname(stem), { recursive: true });
      }
      console.error(`[colab-a100] segment-stage-cache dir=segments job="${options.payload.name}" stages=${stageCount}`);
    } else if (stageCacheRoot) {
      await fsp.mkdir(stageCacheRoot, { recursive: true });
      console.error(`[colab-a100] stage-cache dir=${stageCacheHash} job="${options.payload.name}" stages=${stageCount}`);
    }

    const tarPath = path.join(localWorkDir, `mev_dql_job_${jobTag}.tar.gz`);
    let bundlePrepared = false;
    const ensureBundleTarPrepared = async (): Promise<void> => {
      if (bundlePrepared) return;
      await Promise.all([
        fsp.copyFile(workerScriptPath, path.join(bundleDir, "parquet-trace-worker.mjs")),
        fsp.copyFile(livePhysicsPath, path.join(bundleDir, "live-conversion-physics.mjs")),
        fsp.copyFile(physicalCorePath, path.join(bundleDir, "physical-non-conversion-core.mjs")),
        fsp.writeFile(path.join(bundleDir, "job-spec.json"), specJson, { mode: 0o600 }),
        fsp.writeFile(path.join(bundleDir, "remote_dql_runner.py"), REMOTE_DQL_RUNNER_PY, { mode: 0o700 }),
      ]);
      execFileSync("tar", ["-czf", tarPath, "-C", bundleDir, "."], { stdio: ["ignore", "pipe", "pipe"] });
      bundlePrepared = true;
    };

    const remoteTarPath = `content/mev_dql_job_${jobTag}.tar.gz`;
    const stageResults: Array<ColabStageResultEnvelope | undefined> = new Array(stageCount).fill(undefined);
    const stageConsumed = new Array<boolean>(stageCount).fill(false);
    let nextFoldIdx = 0;
    const commitStageResult = (idx: number, envlp: ColabStageResultEnvelope): void => {
      stageResults[idx] = envlp;
      if (!options.onStageResult) return;
      while (nextFoldIdx < stageCount && stageResults[nextFoldIdx] !== undefined) {
        if (!stageConsumed[nextFoldIdx]) {
          stageConsumed[nextFoldIdx] = true;
          const cur = stageResults[nextFoldIdx]!;
          options.onStageResult(nextFoldIdx, cur);
          stageResults[nextFoldIdx] = { ok: true, ...(cur.hardware ? { hardware: cur.hardware } : {}) };
        }
        nextFoldIdx += 1;
      }
    };
    const pendingStages: number[] = [];

    try {
      for (let stageIdx = 0; stageIdx < stageCount; stageIdx++) {
        const cachedStageGz = resolveStageGzPath(stageIdx);
        if (cachedStageGz && !fs.existsSync(cachedStageGz) && fallbackStageCacheRoot) {
          const fbStageGz = path.join(fallbackStageCacheRoot, `stage_${stageIdx}.json.gz`);
          if (fs.existsSync(fbStageGz)) {
            await fsp.copyFile(fbStageGz, cachedStageGz).catch(() => {});
          }
        }
        if (cachedStageGz && fs.existsSync(cachedStageGz)) {
          try {
            const cachedEnv = JSON.parse(zlib.gunzipSync(await fsp.readFile(cachedStageGz)).toString("utf8")) as ColabStageResultEnvelope;
            if (cachedEnv?.ok) {
              state.hardwareInfo ??= cachedEnv.hardware;
              console.error(`[colab-a100] reused checkpointed stage=${stageIdx + 1}/${stageCount}`);
              commitStageResult(stageIdx, cachedEnv);
              continue;
            }
          } catch {
            // Fall through and recompute corrupted cache file
          }
        }
        pendingStages.push(stageIdx);
      }

      if (pendingStages.length > 0) {
        const defaultPoolSize = testTransport ? 1 : 8;
        const envPoolRaw = process.env.MEV_COLAB_POOL_SIZE?.trim();
        const maxPoolSize = envPoolRaw ? Math.max(1, Math.min(16, Number(envPoolRaw) || 1)) : defaultPoolSize;

        interface WorkUnit {
          readonly unitKey: string;
          readonly stageIdx: number;
          readonly sliceIdx: number;
          readonly sliceCount: number;
          readonly taskSlice?: { readonly start: number; readonly end: number };
        }

        const workUnits: WorkUnit[] = [];
        const sliceEnvelopesByStage = new Map<number, Array<ColabStageResultEnvelope | undefined>>();
        const useSubStageSlicing =
          !testTransport &&
          options.payload.kind === "worker-batches" &&
          maxPoolSize > 1 &&
          pendingStages.length < maxPoolSize;

        const stagesArr = (jobSpecForTar.stages as Array<{ tasks: readonly Record<string, unknown>[] }> | undefined) ?? [];
        for (const stageIdx of pendingStages) {
          const stTasks = stagesArr[stageIdx]?.tasks ?? [];
          if (useSubStageSlicing && stTasks.length > 2) {
            const sliceSize = 2;
            const slices: Array<{ start: number; end: number }> = [];
            for (let s = 0; s < stTasks.length; s += sliceSize) {
              slices.push({ start: s, end: Math.min(stTasks.length, s + sliceSize) });
            }
            const envArr: Array<ColabStageResultEnvelope | undefined> = new Array(slices.length).fill(undefined);
            sliceEnvelopesByStage.set(stageIdx, envArr);
            for (let sIdx = 0; sIdx < slices.length; sIdx++) {
              const sl = slices[sIdx]!;
              const unitKey = `${stageIdx}_s${sl.start}_${sl.end}`;
              const sliceCacheGz = resolveStageGzPath(stageIdx, `s${sl.start}_${sl.end}`);
              if (sliceCacheGz && fs.existsSync(sliceCacheGz)) {
                try {
                  const cachedSlice = JSON.parse(
                    zlib.gunzipSync(await fsp.readFile(sliceCacheGz)).toString("utf8"),
                  ) as ColabStageResultEnvelope;
                  if (cachedSlice?.ok) {
                    state.hardwareInfo ??= cachedSlice.hardware;
                    console.error(
                      `[colab-a100] reused checkpointed stage=${stageIdx + 1}/${stageCount}[${sl.start}:${sl.end}]`,
                    );
                    envArr[sIdx] = cachedSlice;
                    continue;
                  }
                } catch {
                  // Recompute corrupted slice cache
                }
              }
              workUnits.push({
                unitKey,
                stageIdx,
                sliceIdx: sIdx,
                sliceCount: slices.length,
                taskSlice: sl,
              });
            }
            if (envArr.every((e) => e !== undefined)) {
              const merged: ColabStageResultEnvelope = {
                ok: true,
                hardware: envArr[0]?.hardware,
                results: envArr.flatMap((e) => e!.results ?? []),
              };
              commitStageResult(stageIdx, merged);
              const cachedStageGz = resolveStageGzPath(stageIdx);
              if (cachedStageGz) {
                try {
                  const tmpMerged = `${cachedStageGz}.tmp.${process.pid}`;
                  await fsp.writeFile(tmpMerged, zlib.gzipSync(Buffer.from(JSON.stringify(merged), "utf8"), { level: 1 }));
                  await fsp.rename(tmpMerged, cachedStageGz);
                } catch {
                  // Individual slice `.json.gz` files are already cached; skip single-string coalesce if >512 MiB.
                }
              }
            }
          } else {
            workUnits.push({
              unitKey: `${stageIdx}`,
              stageIdx,
              sliceIdx: 0,
              sliceCount: 1,
            });
          }
        }

        if (workUnits.length > 0) {
          await ensureBundleTarPrepared();
          const warmPoolDisabled =
            cfg.disableWarmPool === true ||
            process.env.MEV_COLAB_DISABLE_WARM_POOL === "1" ||
            (testTransport !== null && !cfg.warmPoolStatePath && process.env.MEV_COLAB_WARM_POOL_STATE_FILE === undefined);
          let usingWarmPool = false;
          let candidateSessions: string[] = [];
          let desiredSessions = Math.max(1, Math.min(maxPoolSize, workUnits.length));
          let warmPoolTargetCount = 0;
          const sessionEndpointByName = new Map<string, string>();
          const retiredEndpoints = new Set<string>();
          let initialPoolThrottled = false;

          if (!warmPoolDisabled) {
            const warmCheck = await resolveReadyWarmPoolSessions({
              stateFilePath: cfg.warmPoolStatePath,
              minReady: cfg.minWarmPoolReady,
              cfg,
              execCli: transport.execCli.bind(transport),
            });
            if (warmCheck.sufficientToSkipGrab) {
              usingWarmPool = true;
              const selectedWarm = warmCheck.readySessions.slice(0, Math.max(1, maxPoolSize));
              candidateSessions = selectedWarm.map((s) => s.sessionName);
              for (const s of selectedWarm) {
                sessionEndpointByName.set(s.sessionName, s.endpoint);
              }
              desiredSessions = candidateSessions.length;
              warmPoolTargetCount = Math.min(
                Math.max(1, maxPoolSize),
                workUnits.length,
                Math.max(candidateSessions.length, warmCheck.targetCount),
              );
              state.warmPoolSessionUsed = candidateSessions[0];
              console.error(
                `[colab-a100] warm-pool ready (${candidateSessions.length} us-east4 session(s) >= ${warmCheck.minReady}: ${candidateSessions.join(", ")}) -> skipping VM provisioning, transferring job bundle to warm cache only`,
              );
            }
          }

          if (!usingWarmPool) {
            await ensureAutoSessionStarted(state, options.config);
            desiredSessions = Math.max(1, Math.min(maxPoolSize, workUnits.length));
            if (desiredSessions > 1) {
              const expRes = await ensureSessionPoolSize(state, desiredSessions, options.config);
              initialPoolThrottled = expRes.throttled;
            }
            candidateSessions = [state.sessionName, ...state.extraSessions].slice(0, desiredSessions);
          }

          const uploadChecks = await Promise.all(
            candidateSessions.map(async (sessName, idx) => {
              const uploadTarRes = await transport.execCli({
                bin: cfg.colabBin,
                args: [...globalArgs, "upload", "-s", sessName, tarPath, remoteTarPath],
                env,
                timeoutMs: 120_000,
              });
              return { sessName, idx, uploadTarRes };
            }),
          );

          const healthySessions: string[] = [];
          for (const item of uploadChecks) {
            if (item.uploadTarRes.exitCode === 0) {
              healthySessions.push(item.sessName);
            } else if (candidateSessions.length === 1) {
              assert.equal(
                item.uploadTarRes.exitCode,
                0,
                `colab upload job bundle failed (${item.uploadTarRes.exitCode}): ${(item.uploadTarRes.stderr || item.uploadTarRes.stdout).trim()}`,
              );
            } else {
              initialPoolThrottled = true;
              const droppedEp = sessionEndpointByName.get(item.sessName);
              if (droppedEp) retiredEndpoints.add(droppedEp);
              console.error(
                `[colab-a100] dropping session '${item.sessName}' after bundle upload failure (${item.uploadTarRes.exitCode})`,
              );
            }
          }
          assert(healthySessions.length > 0, "all Colab pool sessions failed bundle upload");

          if (healthySessions.length > 1 || useSubStageSlicing) {
            console.error(
              `[colab-a100] dispatching ${workUnits.length} work unit(s) across ${healthySessions.length} parallel Colab session(s)...`,
            );
          }

          for (let uIdx = 0; uIdx < workUnits.length; uIdx++) {
            const unit = workUnits[uIdx]!;
            const launcherPath = path.join(localWorkDir, `stage_launcher_${unit.unitKey}.py`);
            const cleanupAfter = false;
            await fsp.writeFile(
              launcherPath,
              buildStageLauncherPython(jobTag, unit.stageIdx, stageCount, unit.unitKey, unit.taskSlice, cleanupAfter),
              { mode: 0o600 },
            );
          }

          let activeSessionCount = healthySessions.length;
          const runUnitOnSession = async (sessName: string, unit: WorkUnit): Promise<ColabStageResultEnvelope> => {
            const cachedUnitGz = resolveUnitGzPath(unit);
            const token = options.getGcsToken(true).trim();
            assert(token.length >= 10, "empty GCS bearer token for Colab A100 job");

            const localTokPath = writePrivateSecretTempFile(token);
            try {
              const uploadTokRes = await transport.execCli({
                bin: cfg.colabBin,
                args: [...globalArgs, "upload", "-s", sessName, localTokPath, "content/.mev_gcs_tok"],
                env,
                timeoutMs: 60_000,
              });
              assert.equal(
                uploadTokRes.exitCode,
                0,
                `colab upload GCS token failed (${uploadTokRes.exitCode}): ${(uploadTokRes.stderr || uploadTokRes.stdout).trim()}`,
              );
            } finally {
              fs.rmSync(localTokPath, { force: true });
            }

            const launcherPath = path.join(localWorkDir, `stage_launcher_${unit.unitKey}.py`);
            const execRes = await transport.execCli({
              bin: cfg.colabBin,
              args: [...globalArgs, "exec", "-s", sessName, "--timeout", "0", "-f", launcherPath],
              env,
              timeoutMs: 0,
              streamOutput: true,
            });

            const remoteGzPath = `content/mev_dql_result_${jobTag}_stage_${unit.unitKey}.json.gz`;
            const localGzPath = path.join(
              localWorkDir,
              activeSessionCount > 1 || desiredSessions > 1
                ? `result_${jobTag}_stage_${unit.unitKey}_${sessName}.json.gz`
                : `result_${jobTag}_stage_${unit.unitKey}.json.gz`,
            );
            let downloadedEnvelope: ColabStageResultEnvelope | undefined;

            const dlRes = await transport.execCli({
              bin: cfg.colabBin,
              args: [...globalArgs, "download", "-s", sessName, remoteGzPath, localGzPath],
              env,
              timeoutMs: 120_000,
            });

            if (dlRes.exitCode === 0 && fs.existsSync(localGzPath)) {
              const rawJson = zlib.gunzipSync(await fsp.readFile(localGzPath)).toString("utf8");
              downloadedEnvelope = JSON.parse(rawJson) as ColabStageResultEnvelope;
              state.hardwareInfo ??= downloadedEnvelope.hardware;
            }

            const combinedLogs = `${execRes.stdout}\n${execRes.stderr}`;
            const hasSuccessMarker = combinedLogs.includes(`__MEV_COLAB_EXIT__=0`);
            const hasFailureMarker = combinedLogs.includes(`__MEV_COLAB_EXIT__=1`);

            if (execRes.exitCode !== 0 || hasFailureMarker || !hasSuccessMarker || !downloadedEnvelope?.ok) {
              const detail =
                downloadedEnvelope?.error ||
                (dlRes.exitCode !== 0 ? `download failed (${dlRes.exitCode}): ${(dlRes.stderr || dlRes.stdout).trim()}` : "") ||
                combinedLogs.trim() ||
                `colab exec exited with code ${execRes.exitCode}`;
              throw new Error(`Colab A100 stage ${unit.unitKey} failed on '${sessName}': ${detail}`);
            }

            if (cachedUnitGz && fs.existsSync(localGzPath)) {
              const tmpCache = `${cachedUnitGz}.tmp.${process.pid}.${sessName}`;
              await fsp.copyFile(localGzPath, tmpCache);
              await fsp.rename(tmpCache, cachedUnitGz);
            }
            return downloadedEnvelope;
          };

          const totalUnits = workUnits.length;
          const initialModulo = Math.max(1, healthySessions.length);
          const slotQueues: number[][] = Array.from({ length: initialModulo }, () => []);
          const overflowQueue: number[] = [];
          for (let i = 0; i < totalUnits; i++) {
            const w = workUnits[i]!;
            const stableKey = w.taskSlice ? w.stageIdx * 100 + w.sliceIdx : w.stageIdx;
            slotQueues[stableKey % initialModulo]!.push(i);
          }
          let remainingUnits = totalUnits;
          const unitAttempts = new Map<string, number>();
          const activeHealthySet = new Set<string>(healthySessions);
          let fatalError: unknown = null;
          const jobAbort = new AbortController();
          let wakeReplenisher: (() => void) | null = null;
          const dynamicWorkerPromises: Promise<void>[] = [];
          const idleWorkerWaiters = new Set<() => void>();
          const wakeIdleWorkers = () => {
            if (idleWorkerWaiters.size === 0) return;
            const waiters = [...idleWorkerWaiters];
            idleWorkerWaiters.clear();
            for (const w of waiters) w();
          };
          const waitForWorkOrDone = (): Promise<void> =>
            new Promise<void>((resolve) => {
              if (remainingUnits <= 0 || fatalError !== null || jobAbort.signal.aborted) {
                resolve();
                return;
              }
              const done = () => {
                idleWorkerWaiters.delete(done);
                jobAbort.signal.removeEventListener("abort", done);
                resolve();
              };
              idleWorkerWaiters.add(done);
              jobAbort.signal.addEventListener("abort", done, { once: true });
            });

          const popOwnUnit = (slotIdx: number): { unit: WorkUnit; uIdx: number } | null => {
            if (slotIdx >= 0 && slotIdx < slotQueues.length && slotQueues[slotIdx]!.length > 0) {
              const uIdx = slotQueues[slotIdx]!.shift()!;
              return { unit: workUnits[uIdx]!, uIdx };
            }
            return null;
          };

          const stealWaitingUnit = (): { unit: WorkUnit; uIdx: number } | null => {
            if (overflowQueue.length > 0) {
              const uIdx = overflowQueue.shift()!;
              return { unit: workUnits[uIdx]!, uIdx };
            }
            let bestSlot = -1;
            let bestLen = 0;
            for (let s = 0; s < slotQueues.length; s++) {
              if (slotQueues[s]!.length > bestLen) {
                bestLen = slotQueues[s]!.length;
                bestSlot = s;
              }
            }
            if (bestSlot >= 0) {
              const uIdx = slotQueues[bestSlot]!.shift()!;
              return { unit: workUnits[uIdx]!, uIdx };
            }
            return null;
          };

          const consumeQueueOnSession = async (sessName: string, affinitySlot = -1): Promise<void> => {
            while (remainingUnits > 0 && fatalError === null && !jobAbort.signal.aborted) {
              let claimed = popOwnUnit(affinitySlot);
              if (!claimed) {
                // Yield one microtask so every peer slot claims its own head unit first before any work-stealing
                await Promise.resolve();
                if (remainingUnits <= 0 || fatalError !== null || jobAbort.signal.aborted) break;
                claimed = popOwnUnit(affinitySlot) ?? stealWaitingUnit();
              }
              if (!claimed) {
                // Keep healthy idle workers alive while peers still have in-flight units:
                // if a peer fails and requeues the final unit onto overflowQueue, an idle
                // healthy worker must wake up and run it instead of all workers exiting early.
                await waitForWorkOrDone();
                continue;
              }
              const { unit, uIdx } = claimed;
              const attempt = (unitAttempts.get(unit.unitKey) ?? 0) + 1;
              unitAttempts.set(unit.unitKey, attempt);
              try {
                const resEnv = await runUnitOnSession(sessName, unit);
                remainingUnits -= 1;
                if (unit.taskSlice) {
                  const arr = sliceEnvelopesByStage.get(unit.stageIdx)!;
                  arr[unit.sliceIdx] = resEnv;
                  if (arr.every((e) => e !== undefined)) {
                    const merged: ColabStageResultEnvelope = {
                      ok: true,
                      hardware: arr[0]?.hardware,
                      results: arr.flatMap((e) => e!.results ?? []),
                    };
                    commitStageResult(unit.stageIdx, merged);
                    const cachedStageGz = resolveStageGzPath(unit.stageIdx);
                    if (cachedStageGz) {
                      try {
                        const tmpMerged = `${cachedStageGz}.tmp.${process.pid}`;
                        await fsp.writeFile(
                          tmpMerged,
                          zlib.gzipSync(Buffer.from(JSON.stringify(merged), "utf8"), { level: 1 }),
                        );
                        await fsp.rename(tmpMerged, cachedStageGz);
                      } catch {
                        // Individual slice `.json.gz` files are already cached; skip single-string coalesce if >512 MiB.
                      }
                    }
                  }
                } else {
                  commitStageResult(unit.stageIdx, resEnv);
                }
                if (remainingUnits === 0) {
                  jobAbort.abort();
                  wakeIdleWorkers();
                }
              } catch (err) {
                if (attempt < 2 && activeHealthySet.size > 1) {
                  activeHealthySet.delete(sessName);
                  const failedEp = sessionEndpointByName.get(sessName);
                  if (failedEp) retiredEndpoints.add(failedEp);
                  activeSessionCount = activeHealthySet.size;
                  overflowQueue.push(uIdx);
                  if (affinitySlot >= 0 && affinitySlot < slotQueues.length) {
                    while (slotQueues[affinitySlot]!.length > 0) {
                      overflowQueue.push(slotQueues[affinitySlot]!.shift()!);
                    }
                  }
                  console.error(
                    `[colab-a100] session '${sessName}' failed unit=${unit.unitKey}; retiring session and requeueing onto remaining ${activeHealthySet.size} session(s)...`,
                  );
                  wakeIdleWorkers();
                  wakeReplenisher?.();
                  break;
                }
                fatalError = err;
                jobAbort.abort();
                wakeIdleWorkers();
                break;
              }
            }
            if (remainingUnits === 0) {
              jobAbort.abort();
              wakeIdleWorkers();
            }
          };

          const minSustainedEnv = Number(process.env.MEV_COLAB_MIN_SUSTAINED_SESSIONS ?? "");
          const sustainedTarget = usingWarmPool
            ? 0
            : Math.min(
                desiredSessions,
                Number.isInteger(minSustainedEnv) && minSustainedEnv >= 1 ? minSustainedEnv : 3,
              );
          const baseBackoffEnv = Number(process.env.MEV_COLAB_REPLENISH_BASE_DELAY_MS ?? "");
          const replenishBaseDelayMs =
            Number.isFinite(baseBackoffEnv) && baseBackoffEnv > 0 ? baseBackoffEnv : 60_000;
          const warmRescanEnv = Number(process.env.MEV_COLAB_WARM_POOL_RESCAN_MS ?? "");
          const warmPoolRescanIntervalMs =
            cfg.warmPoolRescanIntervalMs !== undefined && cfg.warmPoolRescanIntervalMs > 0
              ? cfg.warmPoolRescanIntervalMs
              : Number.isFinite(warmRescanEnv) && warmRescanEnv > 0
                ? warmRescanEnv
                : 30_000;

          const sleepOrWake = (ms: number): Promise<void> =>
            new Promise<void>((resolve) => {
              if (jobAbort.signal.aborted || remainingUnits <= 0 || fatalError !== null) {
                resolve();
                return;
              }
              const timer = setTimeout(() => {
                cleanup();
                resolve();
              }, ms);
              const onWake = () => {
                cleanup();
                resolve();
              };
              const cleanup = () => {
                clearTimeout(timer);
                if (wakeReplenisher === onWake) wakeReplenisher = null;
                jobAbort.signal.removeEventListener("abort", onWake);
              };
              wakeReplenisher = onWake;
              jobAbort.signal.addEventListener("abort", onWake, { once: true });
            });

          const replenishPoolLoop = async (): Promise<void> => {
            if (usingWarmPool) {
              if (warmPoolTargetCount <= 1) return;
              let skipNextSleep = false;
              while (!jobAbort.signal.aborted && remainingUnits > 0 && fatalError === null) {
                if (activeHealthySet.size >= warmPoolTargetCount || remainingUnits <= activeHealthySet.size) {
                  await new Promise<void>((resolve) => {
                    const done = () => {
                      wakeReplenisher = null;
                      resolve();
                    };
                    wakeReplenisher = done;
                    jobAbort.signal.addEventListener("abort", done, { once: true });
                  });
                  skipNextSleep = true;
                  continue;
                }
                if (!skipNextSleep) {
                  await sleepOrWake(warmPoolRescanIntervalMs);
                }
                skipNextSleep = false;
                if (jobAbort.signal.aborted || remainingUnits === 0 || fatalError !== null) break;
                if (activeHealthySet.size >= warmPoolTargetCount || remainingUnits <= activeHealthySet.size) continue;

                let rescan: Awaited<ReturnType<typeof resolveReadyWarmPoolSessions>>;
                try {
                  rescan = await resolveReadyWarmPoolSessions({
                    stateFilePath: cfg.warmPoolStatePath,
                    minReady: cfg.minWarmPoolReady,
                    cfg,
                    execCli: transport.execCli.bind(transport),
                  });
                } catch {
                  continue;
                }
                if (jobAbort.signal.aborted || remainingUnits === 0 || fatalError !== null) break;

                for (const s of rescan.readySessions) {
                  if (
                    activeHealthySet.size >= warmPoolTargetCount ||
                    remainingUnits <= activeHealthySet.size ||
                    jobAbort.signal.aborted ||
                    fatalError !== null
                  ) {
                    break;
                  }
                  if (activeHealthySet.has(s.sessionName)) continue;
                  if (rescan.hasSavedState && s.bootstrapped === false) continue;
                  if (retiredEndpoints.has(s.endpoint)) continue;

                  try {
                    const upRes = await transport.execCli({
                      bin: cfg.colabBin,
                      args: [...globalArgs, "upload", "-s", s.sessionName, tarPath, remoteTarPath],
                      env,
                      timeoutMs: 120_000,
                    });
                    if (upRes.exitCode !== 0) {
                      retiredEndpoints.add(s.endpoint);
                      console.error(
                        `[colab-a100] warm-pool hot-attach skipped '${s.sessionName}' (${s.endpoint}): bundle upload failed (${upRes.exitCode})`,
                      );
                      continue;
                    }
                  } catch {
                    retiredEndpoints.add(s.endpoint);
                    continue;
                  }
                  if (jobAbort.signal.aborted || remainingUnits === 0 || fatalError !== null) break;

                  activeHealthySet.add(s.sessionName);
                  sessionEndpointByName.set(s.sessionName, s.endpoint);
                  activeSessionCount = activeHealthySet.size;
                  console.error(
                    `[colab-a100] warm-pool session '${s.sessionName}' (${s.endpoint}) hot-attached mid-job (${activeHealthySet.size}/${warmPoolTargetCount} active)!`,
                  );
                  dynamicWorkerPromises.push(consumeQueueOnSession(s.sessionName, -1));
                  wakeIdleWorkers();
                }
              }
              return;
            }
            if (sustainedTarget <= 1) return;
            let consecutiveFailures = initialPoolThrottled ? 1 : 0;
            let dynSeq = 0;
            while (!jobAbort.signal.aborted && remainingUnits > 0 && fatalError === null) {
              if (activeHealthySet.size >= sustainedTarget) {
                await new Promise<void>((resolve) => {
                  const done = () => {
                    wakeReplenisher = null;
                    resolve();
                  };
                  wakeReplenisher = done;
                  jobAbort.signal.addEventListener("abort", done, { once: true });
                });
                continue;
              }
              if (consecutiveFailures > 0) {
                const waitMs = computeColabReplenishBackoffMs(consecutiveFailures, replenishBaseDelayMs);
                const waitLabel =
                  replenishBaseDelayMs === 60_000
                    ? `${Math.round(waitMs / 60_000)}m`
                    : `${waitMs}ms`;
                console.error(
                  `[colab-a100] active pool ${activeHealthySet.size}/${sustainedTarget} (< ${sustainedTarget}); rate-limit backoff ${waitLabel} before next machine grab (TPU-V6E1 -> TPU-V5E1 -> L4 -> CPU-HM)...`,
                );
                await abortableSleep(waitMs, jobAbort.signal);
                if (jobAbort.signal.aborted || remainingUnits === 0 || fatalError !== null) break;
                if (activeHealthySet.size >= sustainedTarget) continue;
              }
              dynSeq += 1;
              const extraName = `mev-dql-${Date.now().toString(36)}-r${dynSeq}-${randomBytes(2).toString("hex")}`;
              console.error(
                `[colab-a100] runtime replenishing machine [${activeHealthySet.size + 1}/${sustainedTarget}] '${extraName}' (priority: TPU-V6E1 -> TPU-V5E1 -> L4 -> CPU-HM)...`,
              );
              try {
                await startColabA100Session({
                  sessionName: extraName,
                  cleanStale: false,
                  verify: true,
                  config: { ...state.cfg, gpu: "A100" },
                });
                state.extraSessions.push(extraName);
                if (jobAbort.signal.aborted || remainingUnits === 0 || fatalError !== null) break;
                const upRes = await transport.execCli({
                  bin: cfg.colabBin,
                  args: [...globalArgs, "upload", "-s", extraName, tarPath, remoteTarPath],
                  env,
                  timeoutMs: 120_000,
                });
                if (upRes.exitCode !== 0) {
                  throw new Error(`bundle upload failed (${upRes.exitCode})`);
                }
                consecutiveFailures = 0;
                activeHealthySet.add(extraName);
                activeSessionCount = activeHealthySet.size;
                console.error(
                  `[colab-a100] runtime machine '${extraName}' joined pool (${activeHealthySet.size}/${sustainedTarget} active)!`,
                );
                dynamicWorkerPromises.push(consumeQueueOnSession(extraName, -1));
              } catch (err) {
                consecutiveFailures += 1;
                const firstLine =
                  (err instanceof Error ? err.message : String(err)).split(/\r?\n/)[0] ?? "allocation throttled";
                console.error(
                  `[colab-a100] runtime machine grab #${consecutiveFailures} throttled (${firstLine})`,
                );
              }
            }
          };

          const initialWorkers = healthySessions.map((sessName, idx) =>
            consumeQueueOnSession(sessName, idx),
          );
          const replenishPromise = replenishPoolLoop();
          await Promise.all(initialWorkers);
          while (dynamicWorkerPromises.length > 0) {
            const batch = dynamicWorkerPromises.splice(0, dynamicWorkerPromises.length);
            await Promise.all(batch);
          }
          jobAbort.abort();
          await replenishPromise;

          if (fatalError !== null) {
            throw fatalError;
          }
        }
      }

      const finalizedStages = stageResults.map((envlp, idx) => {
        assert(envlp, `missing stage result envelope for stage ${idx}`);
        return envlp;
      });

      state.jobCount += 1;
      const receipt: ColabSessionReceipt =
        buildAutoSessionReceipt(state) ?? {
          sessionName: "stage-cache-hit",
          gpu: state.cfg.gpu,
          highMem: state.cfg.highMem,
          terminated: true,
          verifiedStopped: true,
          stopMethod: "stop-colab-a100.sh",
          verifiedStarted: true,
          reusedSession: true,
          ...(state.hardwareInfo ? { hardwareInfo: state.hardwareInfo } : {}),
        };
      return {
        stages: finalizedStages,
        colabSession: receipt,
        elapsedMs: Date.now() - t0,
      };
    } finally {
      state.localWorkDirs.delete(localWorkDir);
      await fsp.rm(localWorkDir, { recursive: true, force: true }).catch(() => {});
    }
  });
}

export async function runColabA100DqlJob(options: {
  readonly payload: ColabDqlJobPayload;
  readonly getGcsToken: (forceRefresh: boolean) => string;
  readonly config?: Partial<ColabRunnerConfig>;
  readonly onStageResult?: (stageIdx: number, envelope: ColabStageResultEnvelope) => void;
}): Promise<{
  readonly stages: readonly ColabStageResultEnvelope[];
  readonly colabSession: ColabSessionReceipt;
  readonly elapsedMs: number;
}> {
  const existing = colabSessionStorage.getStore();
  if (existing) {
    return executeDqlJobOnActiveState(existing, options);
  }

  const scoped = await withColabA100AutoSession(
    () => {
      const inner = colabSessionStorage.getStore();
      assert(inner, "expected active AsyncLocalStorage Colab session inside withColabA100AutoSession");
      return executeDqlJobOnActiveState(inner, options);
    },
    options.config,
  );
  return {
    stages: scoped.result.stages,
    colabSession: scoped.colabSession ?? scoped.result.colabSession,
    elapsedMs: scoped.result.elapsedMs,
  };
}
