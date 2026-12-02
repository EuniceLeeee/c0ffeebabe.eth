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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const listenerDir = path.resolve(__dirname, "../..");
const workerScriptPath = path.join(__dirname, "parquet-trace-worker.mjs");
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
}

export interface ColabCliExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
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
    gpu: "A100",
    highMem: overrides.highMem ?? true,
    startScriptPath: overrides.startScriptPath ?? path.resolve(listenerDir, "scripts/start-colab-a100.sh"),
    stopScriptPath: overrides.stopScriptPath ?? path.resolve(listenerDir, "scripts/stop-colab-a100.sh"),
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
import json
import os
import platform
import shutil
import subprocess
import sys
import time
import traceback
import urllib.request
import zipfile

WORK_DIR = os.environ.get("MEV_COLAB_WORK_DIR", "/content/mev_dql_work")
OUT_GZ_ENV = os.environ.get("MEV_COLAB_OUT_GZ", "")
TOOLS_DIR = "/content/.mev-tools"
TOKEN_PATH = "/content/.mev_gcs_tok"
DUCKDB_URL = "https://install.duckdb.org/v2.0.1/duckdb-cli-linux-amd64.tar.gz"
NODE_URL = "https://nodejs.org/dist/v22.14.0/node-v22.14.0-linux-x64.tar.xz"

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
    subprocess.run(
        [bin_path, "-c", "INSTALL httpfs; LOAD httpfs;"],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
    )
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
    cpus = max(2, int(hw.get("cpus") or 4))
    shards_sql = "[" + ",".join("'" + u.replace("'", "''") + "'" for u in shards) + "]"
    secret_stmt = (
        f"CREATE OR REPLACE SECRET gcs_tok (TYPE GCS, BEARER_TOKEN '{gcs_token.replace(chr(39), chr(39)*2)}');\\n"
        if gcs_token else ""
    )
    from_block = int(spec["fromBlock"])
    to_block = int(spec["toBlock"])
    user_sql = spec["sql"].strip().rstrip(";")
    full_sql = (
        f"LOAD httpfs;\\n"
        f"SET threads = {cpus};\\n"
        f"SET preserve_insertion_order = false;\\n"
        f"SET enable_external_file_cache = false;\\n"
        f"{secret_stmt}"
        f"CREATE OR REPLACE TEMP VIEW eth_mainnet_raw AS SELECT * FROM read_parquet({shards_sql});\\n"
        f"CREATE OR REPLACE TEMP VIEW eth_mainnet_raw_window AS SELECT * FROM eth_mainnet_raw WHERE block_number BETWEEN {from_block} AND {to_block};\\n"
        f"{user_sql};\\n"
    )
    print(f"[colab-a100] executing DuckDB SQL across {len(shards)} shard(s) ({cpus} threads)...", flush=True)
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
    tasks = stage["tasks"]
    if not tasks:
        return {"ok": True, "hardware": hw, "results": []}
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
        conc = min(len(tasks), max(2, min(cpus // 2, 4)))
    else:
        conc = min(len(tasks), 2)
    duckdb_threads = 4 if ram_gib >= 100.0 else 2
    duckdb_mem_gb = max(6, int((ram_gib * 0.78) // max(1, conc)))
    child_env = os.environ.copy()
    child_env["DUCKDB_BIN"] = duckdb_bin
    child_env["MEV_DUCKDB_THREADS"] = str(duckdb_threads)
    child_env["MEV_DUCKDB_MEMORY_LIMIT"] = f"{duckdb_mem_gb}GB"
    child_env["NODE_OPTIONS"] = "--max-old-space-size=3072"
    if gcs_token:
        child_env["MEV_GCS_BEARER_TOKEN"] = gcs_token

    print(
        f"[colab-a100] stage={stage_idx + 1}/{len(stages)} tasks={len(tasks)} workers={conc} duckdb_threads={duckdb_threads} duckdb_mem={duckdb_mem_gb}GB",
        flush=True,
    )
    results = [None] * len(tasks)

    def exec_one(idx, t):
        tok_id = f"{os.getpid()}_{stage_idx}_{idx}"
        task_path = f"/dev/shm/mev_task_{tok_id}.json"
        out_path = f"/dev/shm/mev_out_{tok_id}.json"
        try:
            with open(task_path, "w", encoding="utf-8") as f:
                json.dump({"duckdbBin": duckdb_bin, "workerInit": worker_init, "task": t}, f)
            last_err = None
            for attempt in range(2):
                try:
                    os.unlink(out_path)
                except OSError:
                    pass
                try:
                    p = subprocess.run(
                        [node_bin, worker_js, "--task-file", task_path, "--out-file", out_path],
                        env=child_env,
                        capture_output=True,
                        text=True,
                        timeout=1800,
                    )
                except subprocess.TimeoutExpired:
                    last_err = f"Worker task {idx} timed out after 1800s (attempt {attempt + 1}/2)"
                    if attempt == 0:
                        print(f"[colab-a100] retrying task {idx}: {last_err}", flush=True)
                        time.sleep(2.0)
                    continue
                if p.returncode == 0:
                    with open(out_path, "r", encoding="utf-8") as f:
                        payload = json.load(f)
                    return idx, payload["result"]
                last_err = f"Worker task {idx} failed (attempt {attempt + 1}/2, exit={p.returncode}): {p.stderr.strip() or p.stdout.strip()}"
                if attempt == 0:
                    print(f"[colab-a100] retrying task {idx}: {last_err[:300]}", flush=True)
                    time.sleep(2.0)
            raise RuntimeError(last_err)
        finally:
            for p in (task_path, out_path):
                try:
                    os.unlink(p)
                except OSError:
                    pass

    done = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=conc) as pool:
        futs = [pool.submit(exec_one, i, t) for i, t in enumerate(tasks)]
        for fut in concurrent.futures.as_completed(futs):
            idx, res = fut.result()
            results[idx] = res
            done += 1
            if done == len(tasks) or done % max(1, len(tasks) // 5) == 0:
                print(f"[colab-a100] stage={stage_idx + 1}/{len(stages)} progress={done}/{len(tasks)}", flush=True)

    return {"ok": True, "hardware": hw, "results": results}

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
        with gzip.open(out_gz, "wt", encoding="utf-8", compresslevel=6) as gz:
            json.dump(envelope, gz)
        print(f"__MEV_COLAB_EXIT__=0 stage={stage_idx}", flush=True)
    except Exception:
        tb = traceback.format_exc()
        try:
            with gzip.open(out_gz, "wt", encoding="utf-8", compresslevel=6) as gz:
                json.dump({"ok": False, "hardware": hw, "error": tb}, gz)
        except Exception:
            pass
        print(tb, file=sys.stderr, flush=True)
        print(f"__MEV_COLAB_EXIT__=1 stage={stage_idx}", file=sys.stderr, flush=True)

if __name__ == "__main__":
    main()
`;

function buildStageLauncherPython(jobTag: string, stageIdx: number, stageCount: number): string {
  return [
    "import os, runpy, shutil, tarfile",
    `JOB_TAG = '${jobTag}'`,
    `STAGE_IDX = ${stageIdx}`,
    `STAGE_COUNT = ${stageCount}`,
    "TAR_PATH = f'/content/mev_dql_job_{JOB_TAG}.tar.gz'",
    "WORK_DIR = f'/content/mev_dql_work_{JOB_TAG}'",
    "OUT_GZ = f'/content/mev_dql_result_{JOB_TAG}_stage_{STAGE_IDX}.json.gz'",
    "if STAGE_IDX == 0 or not os.path.exists(os.path.join(WORK_DIR, 'remote_dql_runner.py')):",
    "    if os.path.exists(WORK_DIR):",
    "        shutil.rmtree(WORK_DIR)",
    "    os.makedirs(WORK_DIR, exist_ok=True)",
    "    with tarfile.open(TAR_PATH, 'r:gz') as tf:",
    "        tf.extractall(WORK_DIR)",
    "os.environ['MEV_COLAB_WORK_DIR'] = WORK_DIR",
    "os.environ['MEV_COLAB_OUT_GZ'] = OUT_GZ",
    "os.environ['MEV_COLAB_STAGE_IDX'] = str(STAGE_IDX)",
    "try:",
    "    runpy.run_path(os.path.join(WORK_DIR, 'remote_dql_runner.py'), run_name='__main__')",
    "finally:",
    "    if STAGE_IDX == STAGE_COUNT - 1:",
    "        shutil.rmtree(WORK_DIR, ignore_errors=True)",
    "        try:",
    "            os.unlink(TAR_PATH)",
    "        except OSError:",
    "            pass",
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
  if (!state.sessionAllocated) return undefined;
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
  try {
    console.error(`[colab-a100] auto-starting A100 High-RAM session '${state.sessionName}'...`);
    const startRes = await startColabA100Session({
      sessionName: state.sessionName,
      cleanStale: true,
      verify: true,
      config: state.cfg,
    });
    state.sessionAllocated = true;
    state.verifiedStarted = startRes.verified;
    state.startMethod = startRes.method;
  } finally {
    state.sessionStarting = false;
  }
}

async function ensureSessionPoolSize(
  state: AutoSessionState,
  desiredSessions: number,
  overrideConfig?: Partial<ColabRunnerConfig>,
): Promise<void> {
  await ensureAutoSessionStarted(state, overrideConfig);
  while (1 + state.extraSessions.length < desiredSessions) {
    const slotIdx = 1 + state.extraSessions.length;
    const extraName = `mev-dql-${Date.now().toString(36)}-p${slotIdx}-${randomBytes(2).toString("hex")}`;
    console.error(
      `[colab-a100] auto-expanding session pool [${slotIdx + 1}/${desiredSessions}] '${extraName}' (A100 -> L4 -> CPU-HM)...`,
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
      const firstLine = (err instanceof Error ? err.message : String(err)).split(/\r?\n/)[0] ?? "allocation refused";
      console.error(
        `[colab-a100] session pool reached account/capacity limit at ${1 + state.extraSessions.length}/${desiredSessions} active session(s) (${firstLine})`,
      );
      break;
    }
  }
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
  },
): Promise<{
  readonly stages: readonly ColabStageResultEnvelope[];
  readonly colabSession: ColabSessionReceipt;
  readonly elapsedMs: number;
}> {
  const t0 = Date.now();
  return runExclusiveOnSession(state, async () => {
    await ensureAutoSessionStarted(state, options.config);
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
      const stageLimit = Math.max(1, options.payload.stageBatchLimit ?? 16);
      const stages: Array<{ tasks: readonly Record<string, unknown>[] }> = [];
      for (let i = 0; i < options.payload.tasks.length; i += stageLimit) {
        stages.push({ tasks: options.payload.tasks.slice(i, i + stageLimit) });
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
    const stageCacheRoot = process.env.MEV_COLAB_STAGE_CACHE_DIR?.trim()
      ? path.join(
          process.env.MEV_COLAB_STAGE_CACHE_DIR.trim(),
          createHash("sha256").update(specJson).digest("hex").slice(0, 24),
        )
      : null;
    if (stageCacheRoot) {
      await fsp.mkdir(stageCacheRoot, { recursive: true });
    }

    await Promise.all([
      fsp.copyFile(workerScriptPath, path.join(bundleDir, "parquet-trace-worker.mjs")),
      fsp.copyFile(physicalCorePath, path.join(bundleDir, "physical-non-conversion-core.mjs")),
      fsp.writeFile(path.join(bundleDir, "job-spec.json"), specJson, { mode: 0o600 }),
      fsp.writeFile(path.join(bundleDir, "remote_dql_runner.py"), REMOTE_DQL_RUNNER_PY, { mode: 0o700 }),
    ]);

    const tarPath = path.join(localWorkDir, `mev_dql_job_${jobTag}.tar.gz`);
    execFileSync("tar", ["-czf", tarPath, "-C", bundleDir, "."], { stdio: ["ignore", "pipe", "pipe"] });

    const remoteTarPath = `content/mev_dql_job_${jobTag}.tar.gz`;
    const stageResults: Array<ColabStageResultEnvelope | undefined> = new Array(stageCount);
    const pendingStages: number[] = [];

    try {
      for (let stageIdx = 0; stageIdx < stageCount; stageIdx++) {
        const cachedStageGz = stageCacheRoot ? path.join(stageCacheRoot, `stage_${stageIdx}.json.gz`) : null;
        if (cachedStageGz && fs.existsSync(cachedStageGz)) {
          try {
            const cachedEnv = JSON.parse(zlib.gunzipSync(await fsp.readFile(cachedStageGz)).toString("utf8")) as ColabStageResultEnvelope;
            if (cachedEnv?.ok) {
              state.hardwareInfo ??= cachedEnv.hardware;
              console.error(`[colab-a100] reused checkpointed stage=${stageIdx + 1}/${stageCount}`);
              stageResults[stageIdx] = cachedEnv;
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
        const desiredSessions = Math.max(1, Math.min(maxPoolSize, pendingStages.length));
        if (desiredSessions > 1) {
          await ensureSessionPoolSize(state, desiredSessions, options.config);
        }

        const candidateSessions = [state.sessionName, ...state.extraSessions].slice(0, desiredSessions);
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
            console.error(
              `[colab-a100] dropping session '${item.sessName}' after bundle upload failure (${item.uploadTarRes.exitCode})`,
            );
          }
        }
        assert(healthySessions.length > 0, "all Colab pool sessions failed bundle upload");

        if (healthySessions.length > 1) {
          console.error(
            `[colab-a100] dispatching ${pendingStages.length} stage(s) across ${healthySessions.length} parallel Colab session(s)...`,
          );
        }

        for (const stageIdx of pendingStages) {
          const launcherPath = path.join(localWorkDir, `stage_launcher_${stageIdx}.py`);
          await fsp.writeFile(launcherPath, buildStageLauncherPython(jobTag, stageIdx, stageCount), { mode: 0o600 });
        }

        const runStageOnSession = async (sessName: string, stageIdx: number): Promise<ColabStageResultEnvelope> => {
          const cachedStageGz = stageCacheRoot ? path.join(stageCacheRoot, `stage_${stageIdx}.json.gz`) : null;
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

          const launcherPath = path.join(localWorkDir, `stage_launcher_${stageIdx}.py`);
          const execRes = await transport.execCli({
            bin: cfg.colabBin,
            args: [...globalArgs, "exec", "-s", sessName, "--timeout", "0", "-f", launcherPath],
            env,
            timeoutMs: 0,
            streamOutput: true,
          });

          const remoteGzPath = `content/mev_dql_result_${jobTag}_stage_${stageIdx}.json.gz`;
          const localGzPath = path.join(
            localWorkDir,
            healthySessions.length > 1
              ? `result_${jobTag}_stage_${stageIdx}_${sessName}.json.gz`
              : `result_${jobTag}_stage_${stageIdx}.json.gz`,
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
            throw new Error(`Colab A100 stage ${stageIdx} failed on '${sessName}': ${detail}`);
          }

          if (cachedStageGz && fs.existsSync(localGzPath)) {
            const tmpCache = `${cachedStageGz}.tmp.${process.pid}.${sessName}`;
            await fsp.copyFile(localGzPath, tmpCache);
            await fsp.rename(tmpCache, cachedStageGz);
          }
          return downloadedEnvelope;
        };

        const workQueue = [...pendingStages];
        const stageAttempts = new Map<number, number>();
        let healthyCount = healthySessions.length;
        let fatalError: unknown = null;

        await Promise.all(
          healthySessions.map(async (sessName) => {
            while (workQueue.length > 0 && fatalError === null) {
              const stageIdx = workQueue.shift();
              if (stageIdx === undefined) break;
              const attempt = (stageAttempts.get(stageIdx) ?? 0) + 1;
              stageAttempts.set(stageIdx, attempt);
              try {
                stageResults[stageIdx] = await runStageOnSession(sessName, stageIdx);
              } catch (err) {
                if (attempt < 2 && healthyCount > 1) {
                  healthyCount -= 1;
                  workQueue.push(stageIdx);
                  console.error(
                    `[colab-a100] session '${sessName}' failed stage=${stageIdx + 1}/${stageCount}; retiring session and requeueing onto remaining ${healthyCount} session(s)...`,
                  );
                  break;
                }
                fatalError = err;
                break;
              }
            }
          }),
        );

        if (fatalError !== null) {
          throw fatalError;
        }
      }

      const finalizedStages = stageResults.map((envlp, idx) => {
        assert(envlp, `missing stage result envelope for stage ${idx}`);
        return envlp;
      });

      state.jobCount += 1;
      const receipt = buildAutoSessionReceipt(state);
      assert(receipt, "expected active Colab session receipt after stage execution");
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
