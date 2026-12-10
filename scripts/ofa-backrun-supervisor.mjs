#!/usr/bin/env node
// Cloud-side detached supervisor for independent MEV Blocker OFA-Backrun process.
// Accepts credentials strictly via stdin JSON (never argv, never written to disk).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const LISTENER_ROOT = join(REPO_ROOT, "listener");
const LOGS_DIR = "/opt/mev-cloud/protocol-acceptance/logs";
const STATE_PATH = join(LOGS_DIR, "ofa-backrun.state.json");
const LOG_PATH = join(LOGS_DIR, "ofa-backrun.log");
const LIVE_JSONL_PATH = join(LOGS_DIR, "ofa-live.jsonl");
const SHADOW_JSONL_PATH = join(LOGS_DIR, "ofa-shadow.jsonl");
const DEFAULT_RPC_FILE = "/home/eunice/ds-rpc.json";
const DEFAULT_MEV_BLOCKER_KEY_FILE = "/home/eunice/.mev-blocker-key.json";
const DEFAULT_NODE_BIN = "/opt/mev-cloud/node-v26.0.0-linux-x64/bin/node";

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readState() {
  if (!existsSync(STATE_PATH)) return null;
  try {
    return JSON.parse(readFileSync(STATE_PATH, "utf8"));
  } catch {
    return null;
  }
}

function normalizePrivateKey(value) {
  const trimmed = typeof value === "string" ? value.trim() : "";
  assert(
    /^(?:0x)?[0-9a-f]{64}$/i.test(trimmed),
    "OWNER_PRIVATE_KEY must be 64 hexadecimal digits (optional 0x prefix)",
  );
  return trimmed.startsWith("0x") || trimmed.startsWith("0X") ? trimmed : `0x${trimmed}`;
}

function normalizeMevBlockerKey(value) {
  const trimmed = typeof value === "string" ? value.trim() : "";
  assert(
    /^(?:0x)?[0-9a-f]{16,128}$/i.test(trimmed),
    "MEV_BLOCKER_KEY is missing or malformed",
  );
  return trimmed;
}

async function readStdinText() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

function tailFile(path, maxLines) {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8").split(/\r?\n/).filter(Boolean);
  return lines.slice(-maxLines);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function handleStop() {
  const state = readState();
  if (!state || !isPidAlive(state.pid)) {
    if (existsSync(STATE_PATH)) unlinkSync(STATE_PATH);
    console.log(JSON.stringify({ action: "stop", status: "not_running" }, null, 2));
    return;
  }
  try {
    process.kill(state.pid, "SIGTERM");
  } catch {
    // Ignore if already exited.
  }
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline && isPidAlive(state.pid)) {
    await sleep(200);
  }
  if (isPidAlive(state.pid)) {
    try {
      process.kill(state.pid, "SIGKILL");
    } catch {
      // Ignore.
    }
  }
  if (existsSync(STATE_PATH)) unlinkSync(STATE_PATH);
  console.log(
    JSON.stringify(
      { action: "stop", status: "stopped", pid: state.pid, mode: state.mode },
      null,
      2,
    ),
  );
}

function handleStatus() {
  const state = readState();
  const running = Boolean(state && isPidAlive(state.pid));
  const jsonlPath = state?.shadowLogPath ?? LIVE_JSONL_PATH;
  const recentRecords = tailFile(jsonlPath, 5).map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return l;
    }
  });
  const totalRecords = existsSync(jsonlPath)
    ? readFileSync(jsonlPath, "utf8").split(/\r?\n/).filter(Boolean).length
    : 0;
  console.log(
    JSON.stringify(
      {
        running,
        pid: running ? state.pid : null,
        mode: state?.mode ?? null,
        startedAt: state?.startedAt ?? null,
        logPath: LOG_PATH,
        recordsPath: jsonlPath,
        totalRecords,
        recentRecords,
        recentLogTail: tailFile(LOG_PATH, 15),
      },
      null,
      2,
    ),
  );
}

function handleLogs() {
  console.log("=== ofa-backrun.log (last 50 lines) ===");
  for (const line of tailFile(LOG_PATH, 50)) console.log(line);
  console.log("=== ofa-live.jsonl (last 20 lines) ===");
  for (const line of tailFile(LIVE_JSONL_PATH, 20)) console.log(line);
}

function readStoredMevBlockerKey() {
  if (!existsSync(DEFAULT_MEV_BLOCKER_KEY_FILE)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(DEFAULT_MEV_BLOCKER_KEY_FILE, "utf8"));
    return typeof parsed?.MEV_BLOCKER_KEY === "string" ? parsed.MEV_BLOCKER_KEY.trim() : undefined;
  } catch {
    return undefined;
  }
}

async function handleStart(mode) {
  const isLive = mode === "broadcast";
  const existing = readState();
  if (existing && isPidAlive(existing.pid)) {
    throw new Error(
      `ofa-backrun is already running (pid=${existing.pid}, mode=${existing.mode}); stop it first with --stop`,
    );
  }

  const rawStdin = await readStdinText();
  let creds = {};
  if (rawStdin.length > 0) {
    creds = JSON.parse(rawStdin);
  }

  const mevBlockerKey = normalizeMevBlockerKey(
    (typeof creds.MEV_BLOCKER_KEY === "string" && creds.MEV_BLOCKER_KEY.trim()) ||
      (typeof process.env.MEV_BLOCKER_KEY === "string" && process.env.MEV_BLOCKER_KEY.trim()) ||
      readStoredMevBlockerKey(),
  );
  const ownerPrivateKey = isLive
    ? normalizePrivateKey(creds.OWNER_PRIVATE_KEY ?? creds.OFA_SIGNER_KEY ?? process.env.OFA_SIGNER_KEY)
    : undefined;

  mkdirSync(LOGS_DIR, { recursive: true, mode: 0o700 });
  const recordsPath = isLive ? LIVE_JSONL_PATH : SHADOW_JSONL_PATH;
  const nodeBin = existsSync(DEFAULT_NODE_BIN) ? DEFAULT_NODE_BIN : process.execPath;
  const logStartOffset = existsSync(LOG_PATH) ? readFileSync(LOG_PATH).length : 0;
  const logFd = openSync(LOG_PATH, "a", 0o600);

  const childEnv = {
    PATH: `${dirname(nodeBin)}:/usr/local/bin:/usr/bin:/bin`,
    HOME: process.env.HOME ?? "/home/eunice",
    MEV_BLOCKER_KEY: mevBlockerKey,
    SEARCHER_DRY_RUN: isLive ? "0" : "1",
    OFA_ALLOW_LIVE_SUBMISSION: isLive ? "1" : "0",
    ...(ownerPrivateKey ? { OFA_SIGNER_KEY: ownerPrivateKey } : {}),
  };

  const explicitIpcIdx = process.argv.indexOf("--ipc-socket");
  const explicitIpcSocket =
    (explicitIpcIdx !== -1 && process.argv[explicitIpcIdx + 1]?.trim()) ||
    process.env.SEARCHER_OFA_PRICE_IPC_PATH?.trim() ||
    "";

  const blocksIdx = process.argv.findIndex((a) => a === "--blocks" || a === "--max-blocks");
  let maxBlocks;
  if (blocksIdx !== -1) {
    const rawBlocks = process.argv[blocksIdx + 1]?.trim() ?? "";
    const parsedBlocks = Number(rawBlocks);
    assert(Number.isSafeInteger(parsedBlocks) && parsedBlocks >= 1, `--blocks must be a positive integer (got ${rawBlocks})`);
    maxBlocks = parsedBlocks;
  }

  const readOptArg = (names) => {
    const idx = process.argv.findIndex((a) => names.includes(a));
    return idx !== -1 ? process.argv[idx + 1]?.trim() : undefined;
  };
  const bribeBpsArg = readOptArg(["--bribe-bps"]);
  const minNetProfitArg = readOptArg(["--min-net-profit-wei"]);
  const minSpreadBpsArg = readOptArg(["--min-spread-bps"]);
  const targetBlockSpanArg = readOptArg(["--target-block-span"]);
  const maxCatchupBlocksArg = readOptArg(["--max-catchup-blocks"]);

  const cliArgs = [
    "--max-old-space-size=4096",
    "--import",
    "tsx",
    "src/searcher/ofa-backrun-cli.ts",
    "--rpc-file",
    DEFAULT_RPC_FILE,
    ...(explicitIpcSocket ? ["--ipc-socket", explicitIpcSocket] : []),
    ...(maxBlocks !== undefined ? ["--blocks", String(maxBlocks)] : []),
    ...(bribeBpsArg ? ["--bribe-bps", bribeBpsArg] : []),
    ...(minNetProfitArg ? ["--min-net-profit-wei", minNetProfitArg] : []),
    ...(minSpreadBpsArg ? ["--min-spread-bps", minSpreadBpsArg] : []),
    ...(targetBlockSpanArg ? ["--target-block-span", targetBlockSpanArg] : []),
    ...(maxCatchupBlocksArg ? ["--max-catchup-blocks", maxCatchupBlocksArg] : []),
    "--shadow-log",
    recordsPath,
  ];

  const child = spawn(
    nodeBin,
    cliArgs,
    {
      cwd: LISTENER_ROOT,
      env: childEnv,
      detached: true,
      stdio: ["ignore", logFd, logFd],
    },
  );
  closeSync(logFd);
  child.unref();

  assert(child.pid, "failed to spawn ofa-backrun-cli.ts");
  const state = {
    pid: child.pid,
    mode: isLive ? "live" : "dry-run",
    ...(maxBlocks !== undefined ? { maxBlocks } : {}),
    startedAt: new Date().toISOString(),
    logPath: LOG_PATH,
    shadowLogPath: recordsPath,
  };
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });

  // Wait up to 180s for startup confirmation (ShadowPriceGraph + catch-up + WS subscribe) or early failure.
  const deadline = Date.now() + 180_000;
  let ready = false;
  while (Date.now() < deadline) {
    await sleep(500);
    const alive = isPidAlive(child.pid);
    const added = existsSync(LOG_PATH)
      ? readFileSync(LOG_PATH).subarray(logStartOffset).toString("utf8")
      : "";
    if (added.includes("listening on wss://") || added.includes("subscribed")) {
      ready = true;
      break;
    }
    if (!alive) {
      if (existsSync(STATE_PATH)) unlinkSync(STATE_PATH);
      console.error("[ofa-backrun-supervisor] process exited during startup:\n" + added.slice(-2000));
      process.exit(1);
    }
  }

  const startupSnippet = existsSync(LOG_PATH)
    ? readFileSync(LOG_PATH)
        .subarray(logStartOffset)
        .toString("utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(-15)
    : [];

  console.log(
    JSON.stringify(
      {
        action: isLive ? "broadcast" : "dryrun",
        status: ready ? "running_ready" : "running_initializing",
        ...state,
        startupLog: startupSnippet,
      },
      null,
      2,
    ),
  );
}

async function main() {
  const modeArg = process.argv[2] ?? "--status";
  if (modeArg === "--broadcast") {
    await handleStart("broadcast");
  } else if (modeArg === "--dryrun") {
    await handleStart("dryrun");
  } else if (modeArg === "--status") {
    handleStatus();
  } else if (modeArg === "--stop") {
    await handleStop();
  } else if (modeArg === "--logs") {
    handleLogs();
  } else {
    throw new Error(`unknown mode ${modeArg}; use --broadcast | --dryrun | --status | --stop | --logs`);
  }
}

main().catch((err) => {
  console.error("[ofa-backrun-supervisor] FAIL:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
