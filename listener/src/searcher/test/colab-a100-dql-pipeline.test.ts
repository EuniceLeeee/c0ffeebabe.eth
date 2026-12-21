import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";
import {
  ColabAuthRequiredError,
  computeColabReplenishBackoffMs,
  runColabA100DqlJob,
  setColabCliTransportForTest,
  withColabA100AutoSession,
  type ColabCliTransport,
} from "../colab-a100-runner.js";
import {
  computeWarmPoolGrabBackoffMs,
  DEFAULT_WARM_POOL_BACKOFF_MAX_MS,
  DEFAULT_WARM_POOL_BACKOFF_STEP_MS,
  reconcileWarmPoolOnce,
  summarizeColabCliError,
  writeWarmPoolStateAtomic,
} from "../colab-warm-pool.js";
import { main as parquetDqlCliMain } from "../parquet-dql-cli.js";
import {
  GCS_SECRET_PLACEHOLDER,
} from "../parquet-trace-worker.mjs";
import {
  resolveTraceWindowFromParquetStore,
  runParquetCombinedEdgesAndCensus,
  runParquetSqlQuery,
  type ParquetStoreManifest,
} from "../parquet-trace-engine.js";
import {
  augmentSqlWithHookDataState,
  mergeSelectorTxCounts,
} from "../sql-incremental-window-cli.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const listenerDir = path.resolve(__dirname, "../../..");
const repoRoot = path.resolve(listenerDir, "..");
const startScriptPath = path.join(listenerDir, "scripts/start-colab-a100.sh");
const stopScriptPath = path.join(listenerDir, "scripts/stop-colab-a100.sh");

const sha256Hex = (data: Buffer | string): string =>
  createHash("sha256").update(data).digest("hex");

const padWord = (v: bigint): string => v.toString(16).padStart(64, "0");
const padAddrTopic = (addr: string): string =>
  `0x000000000000000000000000${addr.toLowerCase().replace(/^0x/, "")}`;
const padAddrWord = (addr: string): string =>
  `000000000000000000000000${addr.toLowerCase().replace(/^0x/, "")}`;

function resolveDuckDbForTest(): string {
  for (const cand of [
    process.env.DUCKDB_BIN,
    "/usr/local/bin/duckdb",
    path.join(os.homedir(), ".duckdb/cli/latest/duckdb"),
  ]) {
    if (cand && fs.existsSync(cand)) return cand;
  }
  return "duckdb";
}

function createFakeColabShim(tmpDir: string, options: {
  readonly initialSessions: readonly string[];
  readonly persistentSessions?: readonly string[];
  readonly stopFailCount?: number;
  readonly whoamiOk?: boolean;
  readonly probeFailCount?: number;
}): { readonly shimPath: string; readonly statePath: string; readonly logPath: string } {
  const shimPath = path.join(tmpDir, "fake-colab");
  const statePath = path.join(tmpDir, "shim-state.json");
  const logPath = path.join(tmpDir, "shim-log.json");

  fs.writeFileSync(
    statePath,
    JSON.stringify({
      sessions: [...options.initialSessions],
      persistent: [...(options.persistentSessions ?? [])],
      stopCalls: 0,
      stopFailCount: options.stopFailCount ?? 0,
      whoamiOk: options.whoamiOk !== false,
      execCalls: 0,
      probeFailCount: options.probeFailCount ?? 0,
    }),
  );
  fs.writeFileSync(logPath, JSON.stringify([]));

  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const statePath = ${JSON.stringify(statePath)};
const logPath = ${JSON.stringify(logPath)};
const args = process.argv.slice(2);
const log = JSON.parse(fs.readFileSync(logPath, "utf8"));
log.push(args);
fs.writeFileSync(logPath, JSON.stringify(log));

const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
const stripGlobal = (a) => {
  const out = [];
  for (let i = 0; i < a.length; i++) {
    if (a[i] === "--auth" || a[i] === "--config") { i++; continue; }
    out.push(a[i]);
  }
  return out;
};
const cmdArgs = stripGlobal(args);
const sub = cmdArgs[0];
if (sub === "whoami") {
  if (!state.whoamiOk) {
    process.stderr.write("No valid default credentials found.\\n");
    process.exit(1);
  }
  process.stdout.write([
    "Email: tester@example.com",
    "Scopes:",
    "  - https://www.googleapis.com/auth/cloud-platform",
    "  - https://www.googleapis.com/auth/userinfo.email",
    "  - https://www.googleapis.com/auth/colaboratory",
  ].join("\\n") + "\\n");
  process.exit(0);
}
if (sub === "sessions") {
  if (state.sessions.length === 0) {
    process.stdout.write("No active sessions.\\n");
  } else {
    for (const s of state.sessions) {
      process.stdout.write("[" + s + "] https://colab.example/" + s + " | Hardware: GPU A100 | Shape: highmem | Variant: GPU\\n");
    }
  }
  process.exit(0);
}
if (sub === "new") {
  const sIdx = cmdArgs.indexOf("-s");
  const target = sIdx >= 0 ? cmdArgs[sIdx + 1] : "mev-dql-unnamed";
  if (!state.sessions.includes(target)) state.sessions.push(target);
  fs.writeFileSync(statePath, JSON.stringify(state));
  process.stdout.write("Created " + target + "\\n");
  process.exit(0);
}
if (sub === "exec") {
  state.execCalls += 1;
  fs.writeFileSync(statePath, JSON.stringify(state));
  if (state.execCalls <= state.probeFailCount) {
    process.stderr.write("simulated readiness probe failure\\n");
    process.exit(1);
  }
  process.stdout.write("[colab-a100-start] probe host=colab-a100 gpu=NVIDIA A100\\n__MEV_COLAB_START_OK__=1\\n");
  process.exit(0);
}
if (sub === "stop") {
  state.stopCalls += 1;
  const sIdx = cmdArgs.indexOf("-s");
  const target = sIdx >= 0 ? cmdArgs[sIdx + 1] : null;
  if (state.stopCalls <= state.stopFailCount) {
    fs.writeFileSync(statePath, JSON.stringify(state));
    process.stderr.write("transient stop delay\\n");
    process.exit(1);
  }
  if (target) {
    if (!state.persistent.includes(target)) {
      state.sessions = state.sessions.filter((x) => x !== target);
    }
  } else {
    state.sessions = state.sessions.filter((x) => state.persistent.includes(x));
  }
  fs.writeFileSync(statePath, JSON.stringify(state));
  process.stdout.write("Stopped.\\n");
  process.exit(0);
}
process.stderr.write("Unsupported fake colab subcommand: " + sub + "\\n");
process.exit(2);
`;

  fs.writeFileSync(shimPath, script, { mode: 0o755 });
  return { shimPath, statePath, logPath };
}

test("start-colab-a100.sh cleans stale mev-dql-* sessions, starts A100 with probe verification, and rolls back on failure", async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "mev-test-start-colab-"));
  try {
    // 0a. Clean stale mev-dql-* while preserving unrelated user-notebook session, provision + exec probe
    const dirOk = path.join(tmpRoot, "start-ok");
    await fsp.mkdir(dirOk, { recursive: true });
    const shimOk = createFakeColabShim(dirOk, {
      initialSessions: ["mev-dql-stale1", "user-notebook"],
    });
    const resOk = spawnSync(
      "bash",
      [startScriptPath, "--session", "mev-dql-live1", "--colab-bin", shimOk.shimPath],
      { encoding: "utf8", timeout: 15_000 },
    );
    assert.equal(resOk.status, 0, `expected exit 0, stderr=${resOk.stderr}`);
    assert.match(resOk.stdout, /action=start session=mev-dql-live1 gpu=A100 high_mem=true verified=true status=ready/);
    const stateOk = JSON.parse(await fsp.readFile(shimOk.statePath, "utf8")) as { sessions: string[] };
    assert.deepEqual(stateOk.sessions.sort(), ["mev-dql-live1", "user-notebook"]);
    const callsOk = JSON.parse(await fsp.readFile(shimOk.logPath, "utf8")) as string[][];
    const stopCallsOk = callsOk.filter((c) => c.includes("stop")).map((c) => c[c.indexOf("-s") + 1]);
    assert.deepEqual(stopCallsOk, ["mev-dql-stale1"], "unrelated user-notebook session must not be stopped");
    const newCall = callsOk.find((c) => c.includes("new"));
    assert(newCall && newCall.includes("--gpu") && newCall[newCall.indexOf("--gpu") + 1] === "A100" && newCall.includes("--high-mem"));

    // 0b. Readiness probe failure rolls back newly allocated runtime via stop-colab-a100.sh
    const dirFail = path.join(tmpRoot, "start-fail");
    await fsp.mkdir(dirFail, { recursive: true });
    const shimFail = createFakeColabShim(dirFail, {
      initialSessions: [],
      probeFailCount: 3,
    });
    const resFail = spawnSync(
      "bash",
      [startScriptPath, "--session", "mev-dql-bad", "--colab-bin", shimFail.shimPath],
      { encoding: "utf8", timeout: 15_000 },
    );
    assert.notEqual(resFail.status, 0, "failed probe must fail startup");
    const stateFail = JSON.parse(await fsp.readFile(shimFail.statePath, "utf8")) as { sessions: string[] };
    assert.deepEqual(stateFail.sessions, [], "rollback stop-colab-a100.sh must terminate unhealthy session");
    const callsFail = JSON.parse(await fsp.readFile(shimFail.logPath, "utf8")) as string[][];
    assert(callsFail.filter((c) => c.includes("stop")).length >= 3, "must rollback each failed attempt");
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("stop-colab-a100.sh retries sticky sessions, handles --all, and fails if session stays active", async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "mev-test-stop-colab-"));
  try {
    // 1a. Targeted --session --verify succeeds after sticky retry on first stop attempt
    const dir1 = path.join(tmpRoot, "case1");
    await fsp.mkdir(dir1, { recursive: true });
    const shim1 = createFakeColabShim(dir1, {
      initialSessions: ["mev-test-s1"],
      stopFailCount: 1,
    });
    const res1 = spawnSync(
      "bash",
      [stopScriptPath, "--session", "mev-test-s1", "--verify", "--colab-bin", shim1.shimPath],
      { encoding: "utf8", timeout: 15_000 },
    );
    assert.equal(res1.status, 0, `expected exit 0, stderr=${res1.stderr}`);
    assert.match(res1.stdout, /verified=true status=terminated/);
    const calls1 = JSON.parse(await fsp.readFile(shim1.logPath, "utf8")) as string[][];
    assert.equal(calls1.filter((c) => c.includes("stop")).length, 2);

    // 1b. --all --verify stops multiple active sessions
    const dir2 = path.join(tmpRoot, "case2");
    await fsp.mkdir(dir2, { recursive: true });
    const shim2 = createFakeColabShim(dir2, {
      initialSessions: ["mev-a", "mev-b"],
    });
    const res2 = spawnSync(
      "bash",
      [stopScriptPath, "--all", "--verify", "--colab-bin", shim2.shimPath],
      { encoding: "utf8", timeout: 15_000 },
    );
    assert.equal(res2.status, 0, `expected exit 0, stderr=${res2.stderr}`);
    assert.match(res2.stdout, /verified=true status=terminated/);
    const calls2 = JSON.parse(await fsp.readFile(shim2.logPath, "utf8")) as string[][];
    const stopTargets2 = calls2.filter((c) => c.includes("stop")).map((c) => c[c.indexOf("-s") + 1]);
    assert.deepEqual(stopTargets2, ["mev-a", "mev-b"]);

    // 1c. Stuck session fails non-zero after 3 verification attempts
    const dir3 = path.join(tmpRoot, "case3");
    await fsp.mkdir(dir3, { recursive: true });
    const shim3 = createFakeColabShim(dir3, {
      initialSessions: ["mev-stuck"],
      persistentSessions: ["mev-stuck"],
    });
    const res3 = spawnSync(
      "bash",
      [stopScriptPath, "--session", "mev-stuck", "--verify", "--colab-bin", shim3.shimPath],
      { encoding: "utf8", timeout: 15_000 },
    );
    assert.notEqual(res3.status, 0, "stuck session must fail verification");
    assert.match(res3.stderr, /remained active or stop failed after 3 attempts/);
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("runColabA100DqlJob isolates GCS bearer token from tarball/exec and guarantees stop on success and failure", async () => {
  const SECRET_TOKEN = "ya29.fake-gcs-token-never-in-tar-or-logs-987654321";
  const inspectDir = await fsp.mkdtemp(path.join(os.tmpdir(), "mev-test-colab-runner-"));
  try {
    // 2a. Happy path
    const happyEvents: Array<{ kind: string; args: readonly string[] }> = [];
    let observedTokPath: string | null = null;
    let allocatedSession = "";

    const happyTransport: ColabCliTransport = {
      async startSessionScript({ args }) {
        assert(args.includes("--gpu") && args[args.indexOf("--gpu") + 1] === "A100");
        assert(args.includes("--high-mem"));
        assert(args.includes("--clean-stale"));
        assert(args.includes("--verify"));
        allocatedSession = args[args.indexOf("--session") + 1]!;
        happyEvents.push({ kind: "start-script", args });
        return { exitCode: 0, stdout: `[colab-a100-start] action=start session=${allocatedSession} status=ready\n`, stderr: "" };
      },
      async execCli({ args }) {
        if (args.includes("whoami")) {
          return {
            exitCode: 0,
            stdout: [
              "Email: tester@example.com",
              "Scopes:",
              "  - https://www.googleapis.com/auth/cloud-platform",
              "  - https://www.googleapis.com/auth/userinfo.email",
              "  - https://www.googleapis.com/auth/colaboratory",
            ].join("\n"),
            stderr: "",
          };
        }
        if (args.includes("sessions")) {
          return { exitCode: 0, stdout: "No active sessions.\n", stderr: "" };
        }
        if (args.includes("upload")) {
          const localPath = args[args.length - 2]!;
          const remotePath = args[args.length - 1]!;
          if (/^content\/mev_dql_job_[a-z0-9_]+\.tar\.gz$/.test(remotePath)) {
            const rawTar = await fsp.readFile(localPath);
            assert(!rawTar.toString("latin1").includes(SECRET_TOKEN), "tar.gz must never contain GCS token");
            const extractDir = path.join(inspectDir, "extracted-happy");
            await fsp.mkdir(extractDir, { recursive: true });
            execFileSync("tar", ["-xzf", localPath, "-C", extractDir]);
            for (const fname of [
              "parquet-trace-worker.mjs",
              "physical-non-conversion-core.mjs",
              "job-spec.json",
              "remote_dql_runner.py",
            ]) {
              const p = path.join(extractDir, fname);
              assert(fs.existsSync(p), `missing ${fname} in uploaded tarball`);
              const txt = await fsp.readFile(p, "utf8");
              assert(!txt.includes(SECRET_TOKEN), `${fname} must not contain GCS token`);
            }
            happyEvents.push({ kind: "upload-tar", args });
          } else if (remotePath === "content/.mev_gcs_tok") {
            const st = fs.statSync(localPath);
            assert.equal(st.mode & 0o777, 0o600, "token temp file must be mode 0600");
            const tokBody = await fsp.readFile(localPath, "utf8");
            assert.equal(tokBody, SECRET_TOKEN);
            observedTokPath = localPath;
            happyEvents.push({ kind: "upload-tok", args });
          }
          return { exitCode: 0, stdout: "Uploaded\n", stderr: "" };
        }
        if (args.includes("exec")) {
          assert(observedTokPath, "token upload must precede exec");
          assert(!fs.existsSync(observedTokPath), "local token temp file must be unlinked before exec");
          for (const a of args) {
            assert(!a.includes(SECRET_TOKEN), "CLI argv must never contain GCS token");
          }
          const launcherFile = args[args.indexOf("-f") + 1]!;
          const launcherCode = await fsp.readFile(launcherFile, "utf8");
          assert(!launcherCode.includes(SECRET_TOKEN), "launcher Python must not embed GCS token");
          happyEvents.push({ kind: "exec", args });
          return { exitCode: 0, stdout: "__MEV_COLAB_EXIT__=0 stage=0\n", stderr: "" };
        }
        if (args.includes("download")) {
          const localGz = args[args.length - 1]!;
          const gz = zlib.gzipSync(
            Buffer.from(
              JSON.stringify({
                ok: true,
                hardware: { gpu: "NVIDIA A100-SXM4-40GB", cpus: 12, ramGiB: 83.48 },
                rows: [{ cnt: 42 }],
              }),
            ),
          );
          await fsp.writeFile(localGz, gz);
          happyEvents.push({ kind: "download", args });
          return { exitCode: 0, stdout: "Downloaded\n", stderr: "" };
        }
        throw new Error(`Unexpected colab args: ${args.join(" ")}`);
      },
      async stopSessionScript({ args }) {
        happyEvents.push({ kind: "stop-script", args });
        assert(args.includes("--session") && args[args.indexOf("--session") + 1] === allocatedSession);
        assert(args.includes("--verify"));
        return { exitCode: 0, stdout: "[colab-a100-stop] verified=true\n", stderr: "" };
      },
    };

    setColabCliTransportForTest(happyTransport);
    const okRes = await runColabA100DqlJob({
      payload: {
        kind: "sql",
        name: "unit-happy",
        shardUris: ["gs://contract_yoyo/unit-test/part-000.parquet"],
        fromBlock: 100,
        toBlock: 110,
        sql: "SELECT 42 AS cnt",
      },
      getGcsToken: () => SECRET_TOKEN,
    });
    assert.deepEqual(okRes.stages[0]?.rows, [{ cnt: 42 }]);
    assert.equal(okRes.colabSession.verifiedStarted, true);
    assert.equal(okRes.colabSession.startMethod, "start-colab-a100.sh");
    assert.equal(okRes.colabSession.terminated, true);
    assert.equal(okRes.colabSession.verifiedStopped, true);
    assert.equal(okRes.colabSession.stopMethod, "stop-colab-a100.sh");
    assert.equal(okRes.colabSession.hardwareInfo?.gpu, "NVIDIA A100-SXM4-40GB");
    assert.deepEqual(
      happyEvents.map((e) => e.kind),
      ["start-script", "upload-tar", "upload-tok", "exec", "download", "stop-script"],
    );

    // 2b. Remote failure STILL runs stop-colab-a100.sh before rejecting
    let stopCalledOnFail = 0;
    const failTransport: ColabCliTransport = {
      async execCli({ args }) {
        if (args.includes("whoami")) {
          return {
            exitCode: 0,
            stdout: [
              "Email: tester@example.com",
              "Scopes:",
              "  - https://www.googleapis.com/auth/userinfo.email",
              "  - https://www.googleapis.com/auth/colaboratory",
            ].join("\n"),
            stderr: "",
          };
        }
        if (args.includes("sessions")) return { exitCode: 0, stdout: "No active sessions.\n", stderr: "" };
        if (args.includes("new") || args.includes("upload")) return { exitCode: 0, stdout: "OK\n", stderr: "" };
        if (args.includes("exec")) {
          return { exitCode: 0, stdout: "", stderr: "Traceback...\n__MEV_COLAB_EXIT__=1 stage=0\n" };
        }
        if (args.includes("download")) {
          const localGz = args[args.length - 1]!;
          await fsp.writeFile(
            localGz,
            zlib.gzipSync(Buffer.from(JSON.stringify({ ok: false, error: "simulated remote failure" }))),
          );
          return { exitCode: 0, stdout: "Downloaded\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      async stopSessionScript({ args }) {
        stopCalledOnFail += 1;
        assert(args.includes("--verify"));
        return { exitCode: 0, stdout: "[colab-a100-stop] verified=true\n", stderr: "" };
      },
    };
    setColabCliTransportForTest(failTransport);
    await assert.rejects(
      () =>
        runColabA100DqlJob({
          payload: {
            kind: "sql",
            name: "unit-fail",
            shardUris: ["gs://contract_yoyo/unit-test/part-000.parquet"],
            fromBlock: 100,
            toBlock: 110,
            sql: "SELECT 1",
          },
          getGcsToken: () => SECRET_TOKEN,
        }),
      /simulated remote failure/,
    );
    assert.equal(stopCalledOnFail, 1, "failed Colab stage must still invoke stop-colab-a100.sh");

    // 2c. withColabA100AutoSession reuses one auto-started session across multiple queries and auto-stops once
    let multiStartCount = 0;
    let multiStopCount = 0;
    const uploadedTarRemotePaths: string[] = [];
    const seenSessionsOnExec = new Set<string>();
    const multiTransport: ColabCliTransport = {
      async startSessionScript({ args }) {
        multiStartCount += 1;
        const sName = args[args.indexOf("--session") + 1]!;
        return { exitCode: 0, stdout: `[colab-a100-start] session=${sName} status=ready\n`, stderr: "" };
      },
      async execCli({ args }) {
        if (args.includes("whoami")) {
          return {
            exitCode: 0,
            stdout: [
              "Email: tester@example.com",
              "Scopes:",
              "  - https://www.googleapis.com/auth/userinfo.email",
              "  - https://www.googleapis.com/auth/colaboratory",
            ].join("\n"),
            stderr: "",
          };
        }
        if (args.includes("sessions")) return { exitCode: 0, stdout: "No active sessions.\n", stderr: "" };
        if (args.includes("upload")) {
          const remotePath = args[args.length - 1]!;
          if (remotePath.startsWith("content/mev_dql_job_")) uploadedTarRemotePaths.push(remotePath);
          return { exitCode: 0, stdout: "Uploaded\n", stderr: "" };
        }
        if (args.includes("exec")) {
          seenSessionsOnExec.add(args[args.indexOf("-s") + 1]!);
          return { exitCode: 0, stdout: "__MEV_COLAB_EXIT__=0 stage=0\n", stderr: "" };
        }
        if (args.includes("download")) {
          const localGz = args[args.length - 1]!;
          await fsp.writeFile(
            localGz,
            zlib.gzipSync(Buffer.from(JSON.stringify({ ok: true, rows: [{ v: seenSessionsOnExec.size }] }))),
          );
          return { exitCode: 0, stdout: "Downloaded\n", stderr: "" };
        }
        throw new Error(`Unexpected colab args: ${args.join(" ")}`);
      },
      async stopSessionScript() {
        multiStopCount += 1;
        return { exitCode: 0, stdout: "[colab-a100-stop] verified=true\n", stderr: "" };
      },
    };
    setColabCliTransportForTest(multiTransport);

    const scoped = await withColabA100AutoSession(async () => {
      const r1 = await runColabA100DqlJob({
        payload: { kind: "sql", name: "q1", shardUris: ["gs://b/p1.parquet"], fromBlock: 1, toBlock: 2, sql: "SELECT 1" },
        getGcsToken: () => SECRET_TOKEN,
      });
      assert.equal(r1.colabSession.terminated, false, "outer scope keeps session warm for subsequent query");
      const r2 = await runColabA100DqlJob({
        payload: { kind: "sql", name: "q2", shardUris: ["gs://b/p2.parquet"], fromBlock: 3, toBlock: 4, sql: "SELECT 2" },
        getGcsToken: () => SECRET_TOKEN,
      });
      assert.equal(r2.colabSession.reusedSession, true);
      return [r1, r2];
    });
    assert.equal(multiStartCount, 1, "start-colab-a100.sh should run once before first query");
    assert.equal(multiStopCount, 1, "stop-colab-a100.sh should run once after last query");
    assert.equal(seenSessionsOnExec.size, 1, "all queries in scope must share one A100 session");
    assert.equal(new Set(uploadedTarRemotePaths).size, 2, "each query must use an isolated tarball path");
    assert.equal(scoped.colabSession?.verifiedStarted, true);
    assert.equal(scoped.colabSession?.terminated, true);
    assert.equal(scoped.colabSession?.verifiedStopped, true);
    assert.equal(scoped.colabSession?.reusedSession, true);

    // 2d. 0-query withColabA100AutoSession is a lazy no-op (starts/stops nothing)
    let noopStart = 0;
    let noopStop = 0;
    setColabCliTransportForTest({
      async execCli() { throw new Error("should not call colab CLI on 0-query scope"); },
      async startSessionScript() { noopStart += 1; return { exitCode: 0, stdout: "", stderr: "" }; },
      async stopSessionScript() { noopStop += 1; return { exitCode: 0, stdout: "", stderr: "" }; },
    });
    const noopRes = await withColabA100AutoSession(async () => "local-only");
    assert.equal(noopRes.result, "local-only");
    assert.equal(noopRes.colabSession, undefined);
    assert.equal(noopStart, 0);
    assert.equal(noopStop, 0);
  } finally {
    setColabCliTransportForTest(null);
    await fsp.rm(inspectDir, { recursive: true, force: true });
  }
});

test("gs:// Parquet queries ban local VM workers, enforce Colab auth, and route worker-batches to Colab A100", async () => {
  const storeUri = `gs://contract_yoyo/unit-test-store-${Date.now()}`;
  const fakeEntries = [{ file: "part-000.parquet", minBlock: 100, maxBlock: 110, rows: 2 }];
  const indexBuf = Buffer.from(JSON.stringify(fakeEntries));
  const indexSha256 = sha256Hex(indexBuf);
  const blockHash = "0x" + "cd".repeat(32);
  const fakeManifest: ParquetStoreManifest = {
    format: "ethereum-parquet-trace-store/v1",
    chainId: 1,
    storeUri,
    window: {
      chainId: 1,
      fromBlock: 100,
      toBlock: 110,
      firstTime: "2026-11-30T00:00:00.000000Z",
      lastTime: "2026-11-30T00:02:00.000000Z",
      headHash: blockHash,
      transactions: "2",
    },
    empty: [],
    segments: [
      {
        id: "seg-001",
        uriPrefix: `${storeUri}/seg-001`,
        indexUri: `${storeUri}/seg-001/_shard-index.json`,
        indexSha256,
        fromBlock: 100,
        toBlock: 110,
        firstTime: "2026-11-30T00:00:00.000000Z",
        lastTime: "2026-11-30T00:02:00.000000Z",
        headHash: blockHash,
        transactions: "2",
        fileCount: 1,
      },
    ],
    updatedAt: "2026-11-30T00:02:00.000000Z",
  };
  const manifestBuf = Buffer.from(JSON.stringify(fakeManifest));

  const prevFetch = globalThis.fetch;
  const prevToken = process.env.MEV_GCS_BEARER_TOKEN;
  const SENTINEL_TOKEN = "ya29.unit-test-mock-gcs-token-only";
  process.env.MEV_GCS_BEARER_TOKEN = SENTINEL_TOKEN;

  const inspectDir = await fsp.mkdtemp(path.join(os.tmpdir(), "mev-test-gcs-route-"));
  const { renderIndependentTraceEdges } = (await import(
    pathToFileURL(path.join(repoRoot, "scripts/independent-trace-edges.mjs")).href
  )) as Record<string, any>;
  const baseEdgeSql: string = await renderIndependentTraceEdges(fakeManifest.window, {
    liveSelectorsOnly: true,
    fixedSource: { snapshotAt: "2026-11-30T00:00:00.000000Z" },
  });
  const augmentedEdgeSql = augmentSqlWithHookDataState(baseEdgeSql, ["0x022c0d9f"]);

  try {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("manifest.json")) {
        return new Response(new Uint8Array(manifestBuf), { status: 200 });
      }
      if (url.includes("_shard-index.json")) {
        return new Response(new Uint8Array(indexBuf), { status: 200 });
      }
      throw new Error(`Unexpected network fetch in unit test: ${url}`);
    }) as typeof globalThis.fetch;

    // 3a. Unauthenticated Colab rejects both SQL & combined edges+census with ColabAuthRequiredError
    setColabCliTransportForTest({
      async execCli({ args }) {
        if (args.includes("whoami")) {
          return { exitCode: 1, stdout: "", stderr: "No valid default credentials found." };
        }
        throw new Error(`Should not invoke ${args.join(" ")} when whoami fails`);
      },
    });

    await assert.rejects(
      () =>
        runParquetSqlQuery({
          storeUri,
          fromBlock: 100,
          toBlock: 110,
          sql: "SELECT 1",
          manifest: fakeManifest,
        }),
      (err: unknown) => err instanceof ColabAuthRequiredError,
    );

    await assert.rejects(
      () =>
        runParquetCombinedEdgesAndCensus({
          storeUri,
          winFrom: 100,
          winTo: 110,
          selectors: ["0x022c0d9f"],
          augmentedEdgeSql,
          mergeCensus: (prior, delta, limit) =>
            mergeSelectorTxCounts({
              selectors: ["0x022c0d9f"],
              prior,
              delta,
              maxUncoveredTargets: limit,
            }),
        }),
      (err: unknown) => err instanceof ColabAuthRequiredError,
    );

    // 3b. Authenticated Colab receives worker-batches spec using GCS_SECRET_PLACEHOLDER (never raw bearer token)
    let uploadedJobSpec: Record<string, any> | null = null;
    setColabCliTransportForTest({
      async execCli({ args }) {
        if (args.includes("whoami")) {
          return {
            exitCode: 0,
            stdout: [
              "Email: tester@example.com",
              "Scopes:",
              "  - https://www.googleapis.com/auth/userinfo.email",
              "  - https://www.googleapis.com/auth/colaboratory",
            ].join("\n"),
            stderr: "",
          };
        }
        if (args.includes("sessions")) return { exitCode: 0, stdout: "No active sessions.\n", stderr: "" };
        if (args.includes("new")) return { exitCode: 0, stdout: "Created\n", stderr: "" };
        if (args.includes("upload")) {
          const localPath = args[args.length - 2]!;
          const remotePath = args[args.length - 1]!;
          if (remotePath.startsWith("content/mev_dql_job_") && remotePath.endsWith(".tar.gz")) {
            const extractDir = path.join(inspectDir, "extracted-route");
            await fsp.mkdir(extractDir, { recursive: true });
            execFileSync("tar", ["-xzf", localPath, "-C", extractDir]);
            uploadedJobSpec = JSON.parse(await fsp.readFile(path.join(extractDir, "job-spec.json"), "utf8"));
          }
          return { exitCode: 0, stdout: "Uploaded\n", stderr: "" };
        }
        if (args.includes("exec")) return { exitCode: 0, stdout: "__MEV_COLAB_EXIT__=0 stage=0\n", stderr: "" };
        if (args.includes("download")) {
          const localGz = args[args.length - 1]!;
          await fsp.writeFile(
            localGz,
            zlib.gzipSync(
              Buffer.from(
                JSON.stringify({
                  ok: true,
                  hardware: { gpu: "NVIDIA A100-SXM4-40GB" },
                  results: [
                    {
                      edges: [],
                      census: {
                        "0x022c0d9f": {
                          selectorTxCount: 1,
                          coveredTxCount: 1,
                          rawFullyCoveredTxCount: 1,
                          fullyCoveredTxCount: 1,
                          classifiedExcludedTxCount: 0,
                          selectorCallCount: 1,
                          preDedupDiscoveredCallCount: 1,
                          classifiedExcludedCallCount: 0,
                          classifiedExcludedByReason: {},
                          rawUncoveredTargets: [],
                          uncoveredTargets: [],
                        },
                      },
                    },
                  ],
                }),
              ),
            ),
          );
          return { exitCode: 0, stdout: "Downloaded\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      async stopSessionScript() {
        return { exitCode: 0, stdout: "[colab-a100-stop] verified=true\n", stderr: "" };
      },
    });

    const routeRes = await runParquetCombinedEdgesAndCensus({
      storeUri,
      winFrom: 100,
      winTo: 110,
      selectors: ["0x022c0d9f"],
      augmentedEdgeSql,
      mergeCensus: (prior, delta, limit) =>
        mergeSelectorTxCounts({
          selectors: ["0x022c0d9f"],
          prior,
          delta,
          maxUncoveredTargets: limit,
        }),
    });
    assert(uploadedJobSpec, "expected worker-batches tarball uploaded to Colab");
    assert.equal(uploadedJobSpec.kind, "worker-batches");
    const firstDuckSql = String(uploadedJobSpec.stages[0].tasks[0].duckdbSql);
    assert(firstDuckSql.includes(GCS_SECRET_PLACEHOLDER), "cloud SQL must use GCS_SECRET_PLACEHOLDER");
    assert(!firstDuckSql.includes(SENTINEL_TOKEN), "cloud SQL inside tar must never embed raw token");
    assert.equal(routeRes.colabSession?.verifiedStopped, true);
    assert.equal(routeRes.census["0x022c0d9f"]?.coveredTxCount, 1);

    // 3c. Non-cloud (local non-source) store paths are forbidden unless test-fixture flag is set
    const prevAllowLocal3 = process.env.MEV_ALLOW_LOCAL_PARQUET_FIXTURE_FOR_TEST;
    delete process.env.MEV_ALLOW_LOCAL_PARQUET_FIXTURE_FOR_TEST;
    try {
      await assert.rejects(
        () =>
          runParquetSqlQuery({
            storeUri: "/tmp/non-source-local-dir",
            fromBlock: 1,
            toBlock: 2,
            sql: "SELECT 1",
          }),
        /Local non-source Parquet store .* is forbidden/,
      );
    } finally {
      if (prevAllowLocal3 === undefined) delete process.env.MEV_ALLOW_LOCAL_PARQUET_FIXTURE_FOR_TEST;
      else process.env.MEV_ALLOW_LOCAL_PARQUET_FIXTURE_FOR_TEST = prevAllowLocal3;
    }
  } finally {
    setColabCliTransportForTest(null);
    globalThis.fetch = prevFetch;
    if (prevToken === undefined) delete process.env.MEV_GCS_BEARER_TOKEN;
    else process.env.MEV_GCS_BEARER_TOKEN = prevToken;
    await fsp.rm(inspectDir, { recursive: true, force: true });
  }
});

test("local ZSTD Parquet fixture end-to-end validates window resolution, DuckDB DQL, physical exclusion census, and parquet-dql-cli query", async () => {
  const duckdbBin = resolveDuckDbForTest();
  const storeDir = await fsp.mkdtemp(path.join(os.tmpdir(), "mev-test-local-parquet-"));
  const segDir = path.join(storeDir, "seg-001");
  await fsp.mkdir(segDir, { recursive: true });
  const shardPath = path.join(segDir, "part-000.parquet");
  const outJsonPath = path.join(storeDir, "cli-query-out.json");

  const USER = "0x1111111111111111111111111111111111111111";
  const ROUTER = "0x2222222222222222222222222222222222222222";
  const POOL = "0x3333333333333333333333333333333333333333";
  const TOKEN_A = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
  const TOKEN_B = "0xdac17f958d2ee523a2206206994597c13d831ec7";
  const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const V2_SWAP_TOPIC = "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822";

  const BLOCK_1_HASH = "0x" + "1a".repeat(32);
  const BLOCK_2_HASH = "0x" + "2b".repeat(32);
  const TX_SWAP_HASH = "0x" + "aa".repeat(32);
  const TX_MINT_HASH = "0x" + "bb".repeat(32);

  // UniswapV2Router -> transferFrom(USER, POOL, 100) + UniswapV2Pair.swap(0, 200, USER, 0x) -> transfer(USER, 200)
  const routerInput = "0xabcdef01";
  const transferFromInput = "0x23b872dd" + padAddrWord(USER) + padAddrWord(POOL) + padWord(100n);
  const swapInput =
    "0x022c0d9f" +
    padWord(0n) +
    padWord(200n) +
    padAddrWord(USER) +
    padWord(128n) +
    padWord(0n);
  const transferOutInput = "0xa9059cbb" + padAddrWord(USER) + padWord(200n);
  const v2SwapData = "0x" + padWord(100n) + padWord(0n) + padWord(0n) + padWord(200n);
  const mintInput = "0x40c10f19" + padAddrWord(USER) + padWord(500_000_000n);

  const buildSql = `
COPY (
  SELECT * FROM (VALUES
    (
      26500001::BIGINT,
      '${BLOCK_1_HASH}'::VARCHAR,
      1::BIGINT,
      0::INTEGER,
      '${TX_SWAP_HASH}'::VARCHAR,
      1::INTEGER,
      '${USER}'::VARCHAR,
      '${ROUTER}'::VARCHAR,
      NULL::VARCHAR,
      '${routerInput}'::VARCHAR,
      '0'::VARCHAR,
      [
        {
          'trace_address': '',
          'trace_type': 'call',
          'call_type': 'call',
          'status': 1::INTEGER,
          'from_address': '${USER}',
          'to_address': '${ROUTER}',
          'input': '${routerInput}',
          'output': '0x',
          'value': '0',
          'subtraces': 2::INTEGER
        },
        {
          'trace_address': '0',
          'trace_type': 'call',
          'call_type': 'call',
          'status': 1::INTEGER,
          'from_address': '${ROUTER}',
          'to_address': '${TOKEN_A}',
          'input': '${transferFromInput}',
          'output': '0x',
          'value': '0',
          'subtraces': 0::INTEGER
        },
        {
          'trace_address': '1',
          'trace_type': 'call',
          'call_type': 'call',
          'status': 1::INTEGER,
          'from_address': '${ROUTER}',
          'to_address': '${POOL}',
          'input': '${swapInput}',
          'output': '0x',
          'value': '0',
          'subtraces': 1::INTEGER
        },
        {
          'trace_address': '1,0',
          'trace_type': 'call',
          'call_type': 'call',
          'status': 1::INTEGER,
          'from_address': '${POOL}',
          'to_address': '${TOKEN_B}',
          'input': '${transferOutInput}',
          'output': '0x',
          'value': '0',
          'subtraces': 0::INTEGER
        }
      ],
      [
        { 'log_index': 0::INTEGER, 'log_address': '${TOKEN_A}', 'topics': ['${TRANSFER_TOPIC}', '${padAddrTopic(USER)}', '${padAddrTopic(POOL)}'], 'data': '0x${padWord(100n)}' },
        { 'log_index': 1::INTEGER, 'log_address': '${TOKEN_B}', 'topics': ['${TRANSFER_TOPIC}', '${padAddrTopic(POOL)}', '${padAddrTopic(USER)}'], 'data': '0x${padWord(200n)}' },
        { 'log_index': 2::INTEGER, 'log_address': '${POOL}', 'topics': ['${V2_SWAP_TOPIC}', '${padAddrTopic(ROUTER)}', '${padAddrTopic(USER)}'], 'data': '${v2SwapData}' }
      ]
    ),
    (
      26500002::BIGINT,
      '${BLOCK_2_HASH}'::VARCHAR,
      1::BIGINT,
      0::INTEGER,
      '${TX_MINT_HASH}'::VARCHAR,
      1::INTEGER,
      '${USER}'::VARCHAR,
      '${TOKEN_A}'::VARCHAR,
      NULL::VARCHAR,
      '${mintInput}'::VARCHAR,
      '0'::VARCHAR,
      [
        {
          'trace_address': '',
          'trace_type': 'call',
          'call_type': 'call',
          'status': 1::INTEGER,
          'from_address': '${USER}',
          'to_address': '${TOKEN_A}',
          'input': '${mintInput}',
          'output': '0x',
          'value': '0',
          'subtraces': 0::INTEGER
        }
      ],
      [
        { 'log_index': 0::INTEGER, 'log_address': '${TOKEN_A}', 'topics': ['${TRANSFER_TOPIC}', '${padAddrTopic("0x0000000000000000000000000000000000000000")}', '${padAddrTopic(USER)}'], 'data': '0x${padWord(500_000_000n)}' }
      ]
    )
  ) AS t(block_number, block_hash, n, transaction_index, tx_hash, receipt_status, from_address, to_address, created, input, value, traces, logs)
) TO '${shardPath.replace(/'/g, "''")}' (FORMAT PARQUET, COMPRESSION ZSTD);
`;

  const prevAllowLocal = process.env.MEV_ALLOW_LOCAL_PARQUET_FIXTURE_FOR_TEST;
  process.env.MEV_ALLOW_LOCAL_PARQUET_FIXTURE_FOR_TEST = "1";
  try {
    const mk = spawnSync(duckdbBin, [], { input: buildSql, encoding: "utf8", timeout: 20_000 });
    assert.equal(mk.status, 0, `duckdb fixture creation failed: ${mk.stderr}`);

    const entries = [{ file: "part-000.parquet", minBlock: 26500001, maxBlock: 26500002, rows: 2 }];
    const indexBytes = Buffer.from(JSON.stringify(entries, null, 2));
    await fsp.writeFile(path.join(segDir, "_shard-index.json"), indexBytes);

    const manifest: ParquetStoreManifest = {
      format: "ethereum-parquet-trace-store/v1",
      chainId: 1,
      storeUri: storeDir,
      window: {
        chainId: 1,
        fromBlock: 26500001,
        toBlock: 26500002,
        firstTime: "2026-11-30T00:00:00.000000Z",
        lastTime: "2026-11-30T00:00:12.000000Z",
        headHash: BLOCK_2_HASH,
        transactions: "2",
      },
      empty: [],
      segments: [
        {
          id: "seg-001",
          uriPrefix: segDir,
          indexUri: path.join(segDir, "_shard-index.json"),
          indexSha256: sha256Hex(indexBytes),
          fromBlock: 26500001,
          toBlock: 26500002,
          firstTime: "2026-11-30T00:00:00.000000Z",
          lastTime: "2026-11-30T00:00:12.000000Z",
          headHash: BLOCK_2_HASH,
          transactions: "2",
          fileCount: 1,
        },
      ],
      updatedAt: "2026-11-30T00:00:12.000000Z",
    };
    await fsp.writeFile(path.join(storeDir, "manifest.json"), JSON.stringify(manifest, null, 2));

    // 4a. Zero-BigQuery window resolution (both exact store & sub-range split)
    const fullWin = await resolveTraceWindowFromParquetStore({
      storeUri: storeDir,
      fromBlock: 26500001,
      toBlock: 26500002,
    });
    assert.deepEqual(fullWin, manifest.window);

    const subWin = await resolveTraceWindowFromParquetStore({
      storeUri: storeDir,
      fromBlock: 26500001,
      toBlock: 26500001,
    });
    assert.equal(subWin.fromBlock, 26500001);
    assert.equal(subWin.toBlock, 26500001);
    assert.equal(subWin.headHash, BLOCK_1_HASH);
    assert.equal(subWin.transactions, "1");

    // 4b. Direct DuckDB SQL via runParquetSqlQuery
    const sqlRes = await runParquetSqlQuery<{ cnt: number; lo: number; hi: number }>({
      storeUri: storeDir,
      fromBlock: 26500001,
      toBlock: 26500002,
      sql: "SELECT COUNT(*) AS cnt, MIN(block_number) AS lo, MAX(block_number) AS hi FROM eth_mainnet_raw_window",
    });
    assert.equal(Number(sqlRes.rows[0]?.cnt), 2);
    assert.equal(Number(sqlRes.rows[0]?.lo), 26500001);
    assert.equal(Number(sqlRes.rows[0]?.hi), 26500002);

    // 4c. Single-scan discovery + integrated physical exclusion census
    const { renderIndependentTraceEdges } = (await import(
      pathToFileURL(path.join(repoRoot, "scripts/independent-trace-edges.mjs")).href
    )) as Record<string, any>;
    const baseEdgeSql: string = await renderIndependentTraceEdges(fullWin, {
      liveSelectorsOnly: true,
      fixedSource: { snapshotAt: "2026-11-30T00:00:00.000000Z" },
    });
    const augmentedEdgeSql = augmentSqlWithHookDataState(baseEdgeSql, ["0x022c0d9f", "0x40c10f19"]);

    const combined = await runParquetCombinedEdgesAndCensus({
      storeUri: storeDir,
      winFrom: 26500001,
      winTo: 26500002,
      selectors: ["0x022c0d9f", "0x40c10f19"],
      augmentedEdgeSql,
      includePhysicalExclusion: true,
      mergeCensus: (prior, delta, limit) =>
        mergeSelectorTxCounts({
          selectors: ["0x022c0d9f", "0x40c10f19"],
          prior,
          delta,
          maxUncoveredTargets: limit,
        }),
    });

    assert.equal(combined.edges.length, 1);
    assert.equal(combined.edges[0]?.selector, "0x022c0d9f");
    assert.equal(combined.edges[0]?.poolAddress, POOL);

    const swapCensus = combined.census["0x022c0d9f"];
    assert(swapCensus, "missing 0x022c0d9f census");
    assert.equal(swapCensus.selectorTxCount, 1);
    assert.equal(swapCensus.coveredTxCount, 1);
    assert.equal(swapCensus.fullyCoveredTxCount, 1);
    assert.equal(swapCensus.classifiedExcludedTxCount, 0);

    const mintCensus = combined.census["0x40c10f19"];
    assert(mintCensus, "missing 0x40c10f19 census");
    assert.equal(mintCensus.selectorTxCount, 1);
    assert.equal(mintCensus.coveredTxCount, 0);
    assert.equal(mintCensus.rawFullyCoveredTxCount, 0);
    assert.equal(mintCensus.fullyCoveredTxCount, 0);
    assert.equal(mintCensus.classifiedExcludedTxCount, 1);
    assert.equal(mintCensus.classifiedExcludedCallCount, 1);
    assert.equal(mintCensus.classifiedExcludedByReason?.["one-sided-outflow-only"], 1);
    assert.deepEqual(mintCensus.uncoveredTargets, []);

    // 4d. parquet-dql-cli.ts `query` end-to-end against local fixture
    await parquetDqlCliMain([
      "query",
      "--sql",
      "SELECT block_number, tx_hash FROM eth_mainnet_raw_window ORDER BY block_number",
      "--parquet-store",
      storeDir,
      "--out",
      outJsonPath,
    ]);
    const cliPayload = JSON.parse(await fsp.readFile(outJsonPath, "utf8")) as Record<string, any>;
    assert.equal(cliPayload.ok, true);
    assert.equal(cliPayload.rowCount, 2);
    assert.equal(Number(cliPayload.rows[0]?.block_number), 26500001);
    assert.equal(cliPayload.rows[1]?.tx_hash, TX_MINT_HASH);

    // 4e. Unified central CLI, delegating secondary TS CLIs, and rewired scripts/*.mjs against local Parquet fixture
    const helpRes = spawnSync(
      process.execPath,
      ["--import", "tsx", path.join(listenerDir, "src/searcher/parquet-dql-cli.ts"), "--help"],
      { cwd: listenerDir, encoding: "utf8", timeout: 15_000 },
    );
    assert.equal(helpRes.status, 0, helpRes.stderr);
    for (const cmd of ["query", "incremental-export", "physical-parity", "sync-parquet-source", "start-colab", "stop-colab", "status"]) {
      assert(helpRes.stdout.includes(cmd), `parquet-dql-cli --help missing subcommand ${cmd}`);
    }
    for (const delegatedCli of [
      { relPath: "src/searcher/sql-incremental-window-cli.ts", expectedSubcommand: "incremental-export" },
      { relPath: "src/searcher/selector-parity-physical-exclusion.ts", expectedSubcommand: "physical-parity" },
    ]) {
      const dRes = spawnSync(
        process.execPath,
        ["--import", "tsx", path.join(listenerDir, delegatedCli.relPath), "--help"],
        { cwd: listenerDir, encoding: "utf8", timeout: 15_000 },
      );
      assert.equal(dRes.status, 0, `${delegatedCli.relPath} --help stderr: ${dRes.stderr}`);
      assert(
        dRes.stdout.includes(delegatedCli.expectedSubcommand),
        `${delegatedCli.relPath} --help missing delegated subcommand ${delegatedCli.expectedSubcommand}`,
      );
    }

    const tsxLoader = path.join(listenerDir, "node_modules/tsx/dist/loader.mjs");
    const winJsonPath = path.join(storeDir, "window.json");
    await fsp.writeFile(winJsonPath, JSON.stringify(fullWin, null, 2));

    // 4e-1. independent-trace-edges.mjs
    const edgesOutDir = path.join(storeDir, "out-independent-edges");
    const edgesRes = spawnSync(
      process.execPath,
      [
        "--import",
        tsxLoader,
        path.join(repoRoot, "scripts/independent-trace-edges.mjs"),
        "--window",
        winJsonPath,
        "--live-selectors-only",
        "--parquet-store",
        storeDir,
        "--out",
        edgesOutDir,
      ],
      { cwd: repoRoot, encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(edgesRes.status, 0, `independent-trace-edges stderr: ${edgesRes.stderr}`);
    const edgesJson = JSON.parse(await fsp.readFile(path.join(edgesOutDir, "edges.json"), "utf8")) as Array<Record<string, any>>;
    const edgesManifest = JSON.parse(await fsp.readFile(path.join(edgesOutDir, "manifest.json"), "utf8")) as Record<string, any>;
    assert.equal(edgesJson.length, 1);
    assert.equal(edgesJson[0]?.selector, "0x022c0d9f");
    assert.equal(edgesManifest.total, 1);
    assert.equal(edgesManifest.storeUri, storeDir);

    // 4e-1b. Targeted --selectors + --verify-no-regression (pass + synthetic fail)
    const targetedOutDir = path.join(storeDir, "out-independent-targeted");
    const targetedRes = spawnSync(
      process.execPath,
      [
        "--import",
        tsxLoader,
        path.join(repoRoot, "scripts/independent-trace-edges.mjs"),
        "--window",
        winJsonPath,
        "--selectors",
        "0x022c0d9f",
        "--verify-no-regression",
        path.join(edgesOutDir, "edges.json"),
        "--parquet-store",
        storeDir,
        "--out",
        targetedOutDir,
      ],
      { cwd: repoRoot, encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(targetedRes.status, 0, `targeted independent-trace-edges stderr: ${targetedRes.stderr}`);
    const regressionDiff = JSON.parse(
      await fsp.readFile(path.join(targetedOutDir, "regression-diff.json"), "utf8"),
    ) as Record<string, any>;
    assert.equal(regressionDiff.lostCount, 0);
    assert.equal(regressionDiff.scopedBaselineTotal, 1);
    assert.equal(regressionDiff.newTotal, 1);

    const syntheticBaselinePath = path.join(storeDir, "synthetic-regression-baseline.json");
    await fsp.writeFile(
      syntheticBaselinePath,
      JSON.stringify([
        ...edgesJson,
        {
          selector: "0x022c0d9f",
          poolAddress: "0x" + "99".repeat(20),
          poolId: null,
          tokenIn: "0x" + "11".repeat(20),
          tokenOut: "0x" + "22".repeat(20),
          observations: "1",
        },
      ]),
    );
    const targetedFailDir = path.join(storeDir, "out-independent-targeted-fail");
    const targetedFailRes = spawnSync(
      process.execPath,
      [
        "--import",
        tsxLoader,
        path.join(repoRoot, "scripts/independent-trace-edges.mjs"),
        "--window",
        winJsonPath,
        "--selectors",
        "0x022c0d9f",
        "--verify-no-regression",
        syntheticBaselinePath,
        "--parquet-store",
        storeDir,
        "--out",
        targetedFailDir,
      ],
      { cwd: repoRoot, encoding: "utf8", timeout: 30_000 },
    );
    assert.notEqual(targetedFailRes.status, 0, "missing synthetic baseline edge must trigger non-zero exit");
    const failDiff = JSON.parse(
      await fsp.readFile(path.join(targetedFailDir, "regression-diff.json"), "utf8"),
    ) as Record<string, any>;
    assert.equal(failDiff.lostCount, 1);

    // 4e-2. selector-live-funding-export.mjs
    const fundOutParent = path.join(storeDir, "out-live-funding");
    const fundExportRes = spawnSync(
      process.execPath,
      [
        "--import",
        tsxLoader,
        path.join(repoRoot, "scripts/selector-live-funding-export.mjs"),
        "--trace-manifest",
        path.join(edgesOutDir, "manifest.json"),
        "--expect-head",
        BLOCK_2_HASH,
        "--parquet-store",
        storeDir,
        "--out",
        fundOutParent,
      ],
      { cwd: repoRoot, encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(fundExportRes.status, 0, `selector-live-funding-export stderr: ${fundExportRes.stderr}`);
    const fundExportSummary = JSON.parse(fundExportRes.stdout.trim()) as Record<string, any>;
    assert.equal(fundExportSummary.rows, 0);
    await fsp.access(fundExportSummary.out);

    // 4e-3. selector-window.mjs (--funding-only)
    const winFundDir = path.join(storeDir, "out-window-funding");
    const winFundRes = spawnSync(
      process.execPath,
      [
        "--import",
        tsxLoader,
        path.join(repoRoot, "scripts/selector-window.mjs"),
        "--funding-only",
        "--window",
        winJsonPath,
        "--parquet-store",
        storeDir,
        "--out",
        winFundDir,
      ],
      { cwd: repoRoot, encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(winFundRes.status, 0, `selector-window --funding-only stderr: ${winFundRes.stderr}`);
    const winFundJson = JSON.parse(await fsp.readFile(path.join(winFundDir, "funding.json"), "utf8")) as Record<string, any>;
    assert.equal(winFundJson.sourceStore, storeDir);
    assert.equal(Array.isArray(winFundJson.rows) ? winFundJson.rows.length : -1, 0);

    // 4e-4. selector-trace-store-maintain.mjs (resize)
    const maintainRes = spawnSync(
      process.execPath,
      [
        "--import",
        tsxLoader,
        path.join(repoRoot, "scripts/selector-trace-store-maintain.mjs"),
        "resize",
        "--from-day",
        "2026-11-30",
        "--through-day",
        "2026-11-30",
        "--parquet-store",
        storeDir,
      ],
      { cwd: repoRoot, encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(maintainRes.status, 0, `selector-trace-store-maintain stderr: ${maintainRes.stderr}`);
    const maintainSummary = JSON.parse(maintainRes.stdout.trim()) as Record<string, any>;
    assert.equal(maintainSummary.status, "unchanged");
    assert.equal(maintainSummary.storeUri, storeDir);

    // 4e-5. ready-bigquery.mjs (--raw-only)
    const readyRawDir = path.join(storeDir, "out-ready-raw");
    const readyRes = spawnSync(
      process.execPath,
      [
        "--import",
        tsxLoader,
        path.join(repoRoot, "scripts/ready-bigquery.mjs"),
        "--raw-only",
        "--from-block",
        "26500001",
        "--to-block",
        "26500002",
        "--parquet-store",
        storeDir,
        "--out",
        readyRawDir,
      ],
      { cwd: repoRoot, encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(readyRes.status, 0, `ready-bigquery --raw-only stderr: ${readyRes.stderr}`);
    const readyPreview = JSON.parse(await fsp.readFile(path.join(readyRawDir, "raw-preview.json"), "utf8")) as Record<string, any>;
    const readyStatus = JSON.parse(await fsp.readFile(path.join(readyRawDir, "status.json"), "utf8")) as Record<string, any>;
    assert.equal(Array.isArray(readyPreview.rows) ? readyPreview.rows.length : -1, 2);
    assert.equal(readyStatus.phase, "raw-complete");
  } finally {
    if (prevAllowLocal === undefined) delete process.env.MEV_ALLOW_LOCAL_PARQUET_FIXTURE_FOR_TEST;
    else process.env.MEV_ALLOW_LOCAL_PARQUET_FIXTURE_FOR_TEST = prevAllowLocal;
    await fsp.rm(storeDir, { recursive: true, force: true });
  }
});

test("runtime pool replenishment enforces 1m -> 2m -> 3m -> 4m -> 5m -> 5m backoff and scales up to 3 machines", async () => {
  assert.equal(computeColabReplenishBackoffMs(1, 60_000), 60_000);
  assert.equal(computeColabReplenishBackoffMs(2, 60_000), 120_000);
  assert.equal(computeColabReplenishBackoffMs(3, 60_000), 180_000);
  assert.equal(computeColabReplenishBackoffMs(4, 60_000), 240_000);
  assert.equal(computeColabReplenishBackoffMs(5, 60_000), 300_000);
  assert.equal(computeColabReplenishBackoffMs(6, 60_000), 300_000);
  assert.equal(computeColabReplenishBackoffMs(99, 60_000), 300_000);

  // Warm-pool daemon backoff: +5m per consecutive failure up to 2h (120m) cap
  assert.equal(DEFAULT_WARM_POOL_BACKOFF_STEP_MS, 5 * 60_000);
  assert.equal(DEFAULT_WARM_POOL_BACKOFF_MAX_MS, 120 * 60_000);
  assert.equal(computeWarmPoolGrabBackoffMs(1), 5 * 60_000);
  assert.equal(computeWarmPoolGrabBackoffMs(2), 10 * 60_000);
  assert.equal(computeWarmPoolGrabBackoffMs(6), 30 * 60_000);
  assert.equal(computeWarmPoolGrabBackoffMs(24), 120 * 60_000);
  assert.equal(computeWarmPoolGrabBackoffMs(119), 120 * 60_000);

  const prevPool = process.env.MEV_COLAB_POOL_SIZE;
  const prevSustained = process.env.MEV_COLAB_MIN_SUSTAINED_SESSIONS;
  const prevBaseDelay = process.env.MEV_COLAB_REPLENISH_BASE_DELAY_MS;
  process.env.MEV_COLAB_POOL_SIZE = "4";
  process.env.MEV_COLAB_MIN_SUSTAINED_SESSIONS = "3";
  process.env.MEV_COLAB_REPLENISH_BASE_DELAY_MS = "15";

  const startedSessions: string[] = [];
  const stoppedSessions: string[] = [];
  let startAttempt = 0;

  const mockTransport: ColabCliTransport = {
    async execCli({ args }) {
      if (args.includes("whoami")) {
        return {
          exitCode: 0,
          stdout: [
            "Email: tester@example.com",
            "Scopes:",
            "  - https://www.googleapis.com/auth/userinfo.email",
            "  - https://www.googleapis.com/auth/colaboratory",
          ].join("\n"),
          stderr: "",
        };
      }
      if (args.includes("sessions")) return { exitCode: 0, stdout: "", stderr: "" };
      if (args.includes("upload")) return { exitCode: 0, stdout: "Uploaded\n", stderr: "" };
      if (args.includes("exec")) {
        await new Promise((r) => setTimeout(r, 40));
        return { exitCode: 0, stdout: "__MEV_COLAB_EXIT__=0 stage=0\n", stderr: "" };
      }
      if (args.includes("download")) {
        const localGz = args[args.length - 1]!;
        const gz = zlib.gzipSync(
          Buffer.from(
            JSON.stringify({
              ok: true,
              hardware: { gpu: "NVIDIA A100-SXM4-40GB", cpus: 12, ramGiB: 83.48 },
              results: [{ ok: true }],
            }),
          ),
        );
        await fsp.writeFile(localGz, gz);
        return { exitCode: 0, stdout: "Downloaded\n", stderr: "" };
      }
      throw new Error(`Unexpected args: ${args.join(" ")}`);
    },
    async startSessionScript({ args }) {
      startAttempt += 1;
      const sess = args[args.indexOf("--session") + 1]!;
      const gpuArg = args[args.indexOf("--gpu") + 1];
      assert.equal(gpuArg, "A100", "must request top-priority A100 tier ladder");
      // 1st start succeeds; 2nd & 3rd get throttled; 4th & 5th succeed dynamically -> reaches 3 machines!
      if (startAttempt === 2 || startAttempt === 3) {
        return { exitCode: 1, stdout: "", stderr: "throttled\n" };
      }
      startedSessions.push(sess);
      return { exitCode: 0, stdout: "[colab-a100-start] verified=true\n", stderr: "" };
    },
    async stopSessionScript({ args }) {
      const sess = args[args.indexOf("--session") + 1]!;
      stoppedSessions.push(sess);
      return { exitCode: 0, stdout: "[colab-a100-stop] verified=true\n", stderr: "" };
    },
  };

  try {
    setColabCliTransportForTest(mockTransport);
    const tasks = Array.from({ length: 6 * 16 }, (_, idx) => ({ id: idx }));
    const res = await runColabA100DqlJob({
      payload: {
        kind: "worker-batches",
        name: "replenish-unit",
        workerInit: {},
        tasks,
        stageBatchLimit: 16,
      },
      getGcsToken: () => "tok-secret-1234567890",
    });
    assert.equal(res.stages.length, 6);
    assert.equal(startedSessions.length, 3, "should replenish dynamically up to 3 active machines");
    assert.deepEqual([...stoppedSessions].sort(), [...startedSessions].sort(), "all 3 machines must stop on finish");
  } finally {
    setColabCliTransportForTest(null);
    if (prevPool === undefined) delete process.env.MEV_COLAB_POOL_SIZE;
    else process.env.MEV_COLAB_POOL_SIZE = prevPool;
    if (prevSustained === undefined) delete process.env.MEV_COLAB_MIN_SUSTAINED_SESSIONS;
    else process.env.MEV_COLAB_MIN_SUSTAINED_SESSIONS = prevSustained;
    if (prevBaseDelay === undefined) delete process.env.MEV_COLAB_REPLENISH_BASE_DELAY_MS;
    else process.env.MEV_COLAB_REPLENISH_BASE_DELAY_MS = prevBaseDelay;
  }
});

test("standalone us-east4 CPU-HM warm pool cleans [?]/non-use4 draws, reaps idle burst TPUs, and skips VM grabs when >= 2 warm VMs ready", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "mev-test-warm-pool-"));
  try {
    const stateFile = path.join(tmpDir, "pool-state.json");
    const unassignedEndpoints: string[] = [];
    const stoppedNames: string[] = [];
    let nowClock = 1_700_000_000_000;
    let newDrawIdx = 0;

    // Seed initial state with an idle burst TPU session (idle 20m >= 15m)
    await writeWarmPoolStateAtomic(stateFile, {
      schemaVersion: 1,
      updatedAtMs: nowClock - 20 * 60_000,
      targetCount: 3,
      minReadyToSkipGrab: 2,
      regionPrefix: "use4",
      consecutiveRateLimitFailures: 0,
      nextRetryNotBeforeMs: 0,
      sessions: [],
      burstLeases: [
        {
          sessionName: "mev-burst-tpu1",
          endpoint: "tpu-v6e1-use4a0-old",
          hardware: "V6E1",
          createdAtMs: nowClock - 30 * 60_000,
          lastActiveAtMs: nowClock - 20 * 60_000,
        },
      ],
    });

    const liveMap = new Map<string, { endpoint: string; hardware: string; shape: string; variant: string }>([
      ["?", { endpoint: "tpu-v5e1-usw4a0-orphan", hardware: "V5E1", shape: "Standard", variant: "TPU" }],
      ["mev-burst-tpu1", { endpoint: "tpu-v6e1-use4a0-old", hardware: "V6E1", shape: "Standard", variant: "TPU" }],
    ]);

    const poolTransport: ColabCliTransport = {
      async execCli({ args }) {
        if (args.includes("sessions")) {
          if (liveMap.size === 0) return { exitCode: 0, stdout: "[colab] No active sessions found on server.\n", stderr: "" };
          const lines = [...liveMap.entries()].map(
            ([n, v]) => `[${n}] ${v.endpoint} | Hardware: ${v.hardware} | Shape: ${v.shape} | Variant: ${v.variant}`,
          );
          return { exitCode: 0, stdout: lines.join("\n") + "\n", stderr: "" };
        }
        if (args.includes("new")) {
          assert(args.includes("--high-mem") && !args.includes("--gpu"), "warm pool must request CPU-HM only");
          const sName = args[args.indexOf("-s") + 1]!;
          newDrawIdx += 1;
          if (newDrawIdx === 1) {
            // 1st draw lands in wrong region usc1 -> must be immediately closed and redrawn!
            liveMap.set(sName, { endpoint: "m-hm-usc1a0-wrong", hardware: "CPU", shape: "High-RAM", variant: "DEFAULT" });
            return { exitCode: 0, stdout: "[colab] Session READY.\n", stderr: "" };
          }
          if (newDrawIdx === 2 || newDrawIdx === 3) {
            // Draws 2 & 3 land in use4 -> slot 1 and slot 2 succeed!
            liveMap.set(sName, {
              endpoint: `m-hm-use4b0-good${newDrawIdx}`,
              hardware: "CPU",
              shape: "High-RAM",
              variant: "DEFAULT",
            });
            return { exitCode: 0, stdout: "[colab] Session READY.\n", stderr: "" };
          }
          // Draw 4 hits Colab 412 rate limit -> must trigger 1m backoff
          return { exitCode: 1, stdout: "", stderr: "[colab] Allocation refused (precondition failed).\n" };
        }
        if (args.includes("stop")) {
          const sIdx = args.indexOf("-s");
          if (sIdx >= 0) {
            const target = args[sIdx + 1]!;
            stoppedNames.push(target);
            liveMap.delete(target);
          } else {
            liveMap.delete("?");
          }
          return { exitCode: 0, stdout: "[colab] Session terminated.\n", stderr: "" };
        }
        if (args.includes("exec")) {
          return {
            exitCode: 0,
            stdout:
              '__MEV_WARM_BOOTSTRAP_JSON__={"hostname":"use4-vm","cpus":8,"freeDiskGiB":192.5}\n__MEV_WARM_HEARTBEAT_JSON__={"ok":true,"freeDiskGiB":192.5}\n',
            stderr: "",
          };
        }
        throw new Error(`Unexpected pool CLI call: ${args.join(" ")}`);
      },
    };

    const stateAfterTick = await reconcileWarmPoolOnce({
      stateFilePath: stateFile,
      targetCount: 3,
      minReadyToSkipGrab: 2,
      baseBackoffMs: 60_000,
      nonTargetRedrawPauseMs: 1,
      transport: poolTransport,
      unassignEndpointFn: async (ep) => {
        unassignedEndpoints.push(ep);
        for (const [k, v] of liveMap.entries()) {
          if (v.endpoint === ep) liveMap.delete(k);
        }
      },
      nowFn: () => nowClock,
    });

    assert(unassignedEndpoints.includes("tpu-v5e1-usw4a0-orphan"), "must unassign [?] orphan endpoint");
    assert(unassignedEndpoints.includes("m-hm-usc1a0-wrong"), "must unassign non-use4 draw immediately");
    assert(stoppedNames.includes("mev-burst-tpu1"), "must auto-stop idle burst TPU session");
    assert.equal(stateAfterTick.sessions.length, 2, "2 us-east4 CPU-HM slots ready before rate limit");
    assert.deepEqual(
      stateAfterTick.sessions.map((s) => s.sessionName),
      ["mev-pool-use4-1", "mev-pool-use4-2"],
    );
    assert.equal(stateAfterTick.consecutiveRateLimitFailures, 1);
    assert.equal(stateAfterTick.nextRetryNotBeforeMs, nowClock + 60_000, "1st rate limit backs off 1m");

    // Now run a multi-stage DQL job while warm pool already has 2 ready us-east4 sessions (>= 2)!
    let startScriptCalls = 0;
    let stopScriptCalls = 0;
    const dispatchedBySession = new Map<string, string[]>();

    const jobTransport: ColabCliTransport = {
      async startSessionScript() {
        startScriptCalls += 1;
        throw new Error("must NEVER start new sessions when warm pool already has >= 2 machines");
      },
      async stopSessionScript() {
        stopScriptCalls += 1;
        throw new Error("must NEVER stop warm-pool sessions after job completion");
      },
      async execCli({ args }) {
        if (args.includes("sessions")) {
          return poolTransport.execCli({ bin: "colab", args });
        }
        if (args.includes("upload")) {
          return { exitCode: 0, stdout: "Uploaded\n", stderr: "" };
        }
        if (args.includes("exec")) {
          const sName = args[args.indexOf("-s") + 1]!;
          const launcherFile = args[args.indexOf("-f") + 1]!;
          const src = await fsp.readFile(launcherFile, "utf8");
          const stMatch = /STAGE_IDX = (\d+)/.exec(src);
          const list = dispatchedBySession.get(sName) ?? [];
          list.push(stMatch?.[1] ?? "?");
          dispatchedBySession.set(sName, list);
          return { exitCode: 0, stdout: "__MEV_COLAB_EXIT__=0 stage=0\n", stderr: "" };
        }
        if (args.includes("download")) {
          const localGz = args[args.length - 1]!;
          const gz = zlib.gzipSync(
            Buffer.from(
              JSON.stringify({
                ok: true,
                hardware: { gpu: null, cpus: 8, ramGiB: 51.0 },
                results: [{ ok: true }],
              }),
            ),
          );
          await fsp.writeFile(localGz, gz);
          return { exitCode: 0, stdout: "Downloaded\n", stderr: "" };
        }
        throw new Error(`Unexpected job CLI call: ${args.join(" ")}`);
      },
    };

    const prevPool = process.env.MEV_COLAB_POOL_SIZE;
    process.env.MEV_COLAB_POOL_SIZE = "4";
    try {
      setColabCliTransportForTest(jobTransport);
      const tasks = Array.from({ length: 4 * 16 }, (_, idx) => ({ id: idx }));
      const jobRes = await runColabA100DqlJob({
        payload: {
          kind: "worker-batches",
          name: "warm-pool-zero-grab-unit",
          workerInit: {},
          tasks,
          stageBatchLimit: 16,
        },
        getGcsToken: () => "tok-secret-warm-pool-test",
        config: {
          warmPoolStatePath: stateFile,
          minWarmPoolReady: 2,
        },
      });
      assert.equal(jobRes.stages.length, 4);
      assert.equal(startScriptCalls, 0, "0 new VMs grabbed when warm pool >= 2");
      assert.equal(stopScriptCalls, 0, "0 warm VMs stopped after job");
      assert.equal(jobRes.colabSession.reusedSession, true);
      assert.equal(jobRes.colabSession.terminated, false);
      assert.deepEqual(dispatchedBySession.get("mev-pool-use4-1"), ["0", "2"], "slot 1 gets deterministic even stages");
      assert.deepEqual(dispatchedBySession.get("mev-pool-use4-2"), ["1", "3"], "slot 2 gets deterministic odd stages");

      // Verify zero affinity drift when stage_0 is already cached in stageCacheDir (`pendingStages = [1, 2, 3]`)
      const stageCacheDir = path.join(tmpDir, "stage-cache");
      const prevCacheEnv = process.env.MEV_COLAB_STAGE_CACHE_DIR;
      process.env.MEV_COLAB_STAGE_CACHE_DIR = stageCacheDir;
      try {
        await runColabA100DqlJob({
          payload: {
            kind: "worker-batches",
            name: "warm-pool-no-drift",
            workerInit: {},
            tasks,
            stageBatchLimit: 16,
          },
          getGcsToken: () => "tok-secret-warm-pool-test",
          config: { warmPoolStatePath: stateFile, minWarmPoolReady: 2 },
        });
        const cacheSubdirs = await fsp.readdir(stageCacheDir);
        assert.equal(cacheSubdirs.length, 1);
        const subCache = path.join(stageCacheDir, cacheSubdirs[0]!);
        // Delete ONLY stage_1 so pending = [1] (queue index i=0, but stageIdx=1 -> MUST go to slot 2, NOT slot 1!)
        await fsp.rm(path.join(subCache, "stage_1.json.gz"), { force: true });
        dispatchedBySession.clear();
        await runColabA100DqlJob({
          payload: {
            kind: "worker-batches",
            name: "warm-pool-no-drift",
            workerInit: {},
            tasks,
            stageBatchLimit: 16,
          },
          getGcsToken: () => "tok-secret-warm-pool-test",
          config: { warmPoolStatePath: stateFile, minWarmPoolReady: 2 },
        });
        assert.equal(dispatchedBySession.get("mev-pool-use4-1"), undefined, "slot 1 must NOT steal single odd stage_1");
        assert.deepEqual(dispatchedBySession.get("mev-pool-use4-2"), ["1"], "stage_1 stays pinned to slot 2 despite stage_0 cache skip");

        // Regression test: when slot 1 finishes early and becomes idle while slot 2 is running
        // the final stage, and slot 2 then fails (e.g. download failure), slot 1 MUST wake up
        // and execute the requeued final stage instead of exiting early with missing stage envelope.
        let failSlot2Once = true;
        const requeueDispatched: string[] = [];
        setColabCliTransportForTest({
          ...jobTransport,
          async execCli(req) {
            const { args } = req;
            if (args.includes("exec")) {
              const sName = args[args.indexOf("-s") + 1]!;
              const launcherFile = args[args.indexOf("-f") + 1]!;
              const src = await fsp.readFile(launcherFile, "utf8");
              const stMatch = /STAGE_IDX = (\d+)/.exec(src);
              const stageIdx = stMatch?.[1] ?? "?";
              requeueDispatched.push(`${sName}:${stageIdx}`);
              if (sName === "mev-pool-use4-2" && stageIdx === "1") {
                await new Promise((r) => setTimeout(r, 30));
              }
              return { exitCode: 0, stdout: `__MEV_COLAB_EXIT__=0 stage=${stageIdx}\n`, stderr: "" };
            }
            if (args.includes("download")) {
              const sName = args[args.indexOf("-s") + 1]!;
              if (sName === "mev-pool-use4-2" && failSlot2Once) {
                failSlot2Once = false;
                return { exitCode: 1, stdout: "", stderr: "transient download reset" };
              }
              return jobTransport.execCli(req);
            }
            return jobTransport.execCli(req);
          },
        });
        const requeueRes = await runColabA100DqlJob({
          payload: {
            kind: "worker-batches",
            name: "warm-pool-final-unit-requeue",
            workerInit: {},
            tasks: Array.from({ length: 2 * 16 }, (_, idx) => ({ id: idx })),
            stageBatchLimit: 16,
          },
          getGcsToken: () => "tok-secret-warm-pool-test",
          config: { warmPoolStatePath: stateFile, minWarmPoolReady: 2 },
        });
        assert.equal(requeueRes.stages.length, 2, "both stages must finish cleanly after final-unit requeue");
        assert.deepEqual(
          requeueDispatched,
          ["mev-pool-use4-1:0", "mev-pool-use4-2:1", "mev-pool-use4-1:1"],
          "idle slot 1 must wake up and finish stage 1 requeued by retired slot 2",
        );
      } finally {
        if (prevCacheEnv === undefined) delete process.env.MEV_COLAB_STAGE_CACHE_DIR;
        else process.env.MEV_COLAB_STAGE_CACHE_DIR = prevCacheEnv;
      }
    } finally {
      setColabCliTransportForTest(null);
      if (prevPool === undefined) delete process.env.MEV_COLAB_POOL_SIZE;
      else process.env.MEV_COLAB_POOL_SIZE = prevPool;
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("warm pool CLI error summary skips update/creating banners and dropped slot bypasses stale slot-3 backoff", async () => {
  assert.equal(
    summarizeColabCliError(
      "[colab] A new version of Colab CLI is available: 0.8.1 (current: 0.8.0)\n[colab] Creating session 'mev-pool-use4-3'...\n",
      "[colab] A new version of Colab CLI is available: 0.8.1 (current: 0.8.0)\nError: TooManyAssignments: usage or capacity limit reached\n",
      1,
    ),
    "Error: TooManyAssignments: usage or capacity limit reached",
  );

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "mev-test-warm-drop-backoff-"));
  try {
    const stateFile = path.join(tmpDir, "pool-state.json");
    const nowClock = 1_700_000_000_000;

    // Prior state: 2/3 live, stuck in 5-minute backoff because slot 3 repeatedly failed.
    await writeWarmPoolStateAtomic(stateFile, {
      schemaVersion: 1,
      updatedAtMs: nowClock - 30_000,
      targetCount: 3,
      minReadyToSkipGrab: 1,
      regionPrefix: "use4",
      consecutiveRateLimitFailures: 10,
      nextRetryNotBeforeMs: nowClock + 240_000,
      sessions: [
        {
          slot: 1,
          sessionName: "mev-pool-use4-1",
          endpoint: "m-hm-use4b0-old1",
          hardware: "CPU-HM",
          shape: "High-RAM",
          regionPrefix: "use4",
          bootstrappedAtMs: nowClock - 3_600_000,
          lastHeartbeatAtMs: nowClock - 60_000,
        },
        {
          slot: 2,
          sessionName: "mev-pool-use4-2",
          endpoint: "m-hm-use4b0-good2",
          hardware: "CPU-HM",
          shape: "High-RAM",
          regionPrefix: "use4",
          bootstrappedAtMs: nowClock - 3_600_000,
          lastHeartbeatAtMs: nowClock - 60_000,
        },
      ],
    });

    // Slot 1 disappeared (only slot 2 remains live -> 1/3 < prior 2/3).
    const liveMap = new Map<string, { endpoint: string; hardware: string; shape: string; variant: string }>([
      ["mev-pool-use4-2", { endpoint: "m-hm-use4b0-good2", hardware: "CPU", shape: "High-RAM", variant: "DEFAULT" }],
    ]);
    const grabbedSlots: string[] = [];

    const transport: ColabCliTransport = {
      async execCli({ args }) {
        if (args.includes("sessions")) {
          const lines = [...liveMap.entries()].map(
            ([n, v]) => `[${n}] ${v.endpoint} | Hardware: ${v.hardware} | Shape: ${v.shape} | Variant: ${v.variant}`,
          );
          return { exitCode: 0, stdout: lines.join("\n") + "\n", stderr: "" };
        }
        if (args.includes("new")) {
          const sName = args[args.indexOf("-s") + 1]!;
          grabbedSlots.push(sName);
          if (sName === "mev-pool-use4-1") {
            liveMap.set(sName, { endpoint: "m-hm-use4b0-new1", hardware: "CPU", shape: "High-RAM", variant: "DEFAULT" });
            return { exitCode: 0, stdout: "[colab] Session READY.\n", stderr: "" };
          }
          return {
            exitCode: 1,
            stdout: "[colab] A new version of Colab CLI is available: 0.8.1 (current: 0.8.0)\n",
            stderr: "[colab] Allocation refused (TooManyAssignments).\n",
          };
        }
        if (args.includes("exec")) {
          return {
            exitCode: 0,
            stdout: '__MEV_WARM_BOOTSTRAP_JSON__={"hostname":"use4-vm","cpus":8,"freeDiskGiB":200}\n',
            stderr: "",
          };
        }
        if (args.includes("stop")) {
          const sIdx = args.indexOf("-s");
          if (sIdx >= 0) liveMap.delete(args[sIdx + 1]!);
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        throw new Error(`Unexpected CLI call: ${args.join(" ")}`);
      },
    };

    const next = await reconcileWarmPoolOnce({
      stateFilePath: stateFile,
      targetCount: 3,
      minReadyToSkipGrab: 1,
      baseBackoffMs: 60_000,
      transport,
      unassignEndpointFn: async () => {},
      nowFn: () => nowClock,
    });

    assert.deepEqual(grabbedSlots, ["mev-pool-use4-1", "mev-pool-use4-3"]);
    assert.equal(next.sessions.find((s) => s.slot === 1)?.endpoint, "m-hm-use4b0-new1");
    assert.equal(next.consecutiveRateLimitFailures, 1, "backoff restarted fresh from slot-3 failure after slot-1 recovered");
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("warm-pool job hot-attaches replaced slot and newly ready slot mid-job without re-attaching retired or unbootstrapped endpoints", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "mev-test-warm-hot-attach-"));
  try {
    const stateFile = path.join(tmpDir, "pool-state.json");
    const nowClock = Date.now();
    const writeState = async (sessions: Array<{ slot: number; sessionName: string; endpoint: string }>) => {
      await writeWarmPoolStateAtomic(stateFile, {
        schemaVersion: 1,
        updatedAtMs: Date.now(),
        targetCount: 3,
        minReadyToSkipGrab: 1,
        regionPrefix: "use4",
        consecutiveRateLimitFailures: 0,
        nextRetryNotBeforeMs: 0,
        sessions: sessions.map((s) => ({
          ...s,
          hardware: "CPU-HM",
          shape: "High-RAM",
          regionPrefix: "use4",
          bootstrappedAtMs: nowClock,
          lastHeartbeatAtMs: nowClock,
        })),
      });
    };

    const liveMap = new Map<string, string>([
      ["mev-pool-use4-1", "m-hm-use4b0-old1"],
      ["mev-pool-use4-2", "m-hm-use4b0-good2"],
    ]);
    await writeState([
      { slot: 1, sessionName: "mev-pool-use4-1", endpoint: "m-hm-use4b0-old1" },
      { slot: 2, sessionName: "mev-pool-use4-2", endpoint: "m-hm-use4b0-good2" },
    ]);

    let failSlot1Once = true;
    let rescanCalls = 0;
    const bundleUploadEvents: string[] = [];
    const executedBySession = new Map<string, string[]>();

    const transport: ColabCliTransport = {
      async startSessionScript() {
        throw new Error("must NEVER provision new VMs in warm-pool mode");
      },
      async stopSessionScript() {
        throw new Error("must NEVER stop warm-pool VMs");
      },
      async execCli({ args }) {
        if (args.includes("sessions")) {
          rescanCalls += 1;
          // Call 1: job startup (old1 + good2).
          // Call 2: immediately after old1 fails -> old1 still listed (MUST be skipped as retired).
          // Call 3: daemon grabbed new1 in `colab sessions`, NOT YET bootstrapped in pool-state.json (MUST be skipped).
          // Call 4+: daemon finished bootstrapping new1 AND slot 3 good3 in pool-state.json (MUST hot-attach!).
          if (rescanCalls === 3) {
            liveMap.set("mev-pool-use4-1", "m-hm-use4b0-new1");
          } else if (rescanCalls === 4) {
            liveMap.set("mev-pool-use4-1", "m-hm-use4b0-new1");
            liveMap.set("mev-pool-use4-3", "m-hm-use4b0-good3");
            await writeState([
              { slot: 1, sessionName: "mev-pool-use4-1", endpoint: "m-hm-use4b0-new1" },
              { slot: 2, sessionName: "mev-pool-use4-2", endpoint: "m-hm-use4b0-good2" },
              { slot: 3, sessionName: "mev-pool-use4-3", endpoint: "m-hm-use4b0-good3" },
            ]);
          }
          const lines = [...liveMap.entries()].map(
            ([name, ep]) => `[${name}] ${ep} | Hardware: CPU | Shape: High-RAM | Variant: DEFAULT`,
          );
          return { exitCode: 0, stdout: lines.join("\n") + "\n", stderr: "" };
        }
        if (args.includes("upload")) {
          const sName = args[args.indexOf("-s") + 1]!;
          const dst = args[args.length - 1] ?? "";
          if (dst.endsWith(".tar.gz")) {
            bundleUploadEvents.push(`${sName}@${liveMap.get(sName) ?? "?"}`);
          }
          return { exitCode: 0, stdout: "Uploaded\n", stderr: "" };
        }
        if (args.includes("exec")) {
          const sName = args[args.indexOf("-s") + 1]!;
          const ep = liveMap.get(sName) ?? "?";
          const launcherFile = args[args.indexOf("-f") + 1]!;
          const src = await fsp.readFile(launcherFile, "utf8");
          const stageIdx = /STAGE_IDX = (\d+)/.exec(src)?.[1] ?? "?";
          if (sName === "mev-pool-use4-1" && ep === "m-hm-use4b0-old1" && failSlot1Once) {
            failSlot1Once = false;
            return { exitCode: 1, stdout: "", stderr: "RuntimeError: Connection was lost." };
          }
          // Slow down slot 2 slightly so mid-job rescan ticks fire while remaining stages are still queued
          if (sName === "mev-pool-use4-2") {
            await new Promise((r) => setTimeout(r, 35));
          } else {
            await new Promise((r) => setTimeout(r, 15));
          }
          const list = executedBySession.get(`${sName}@${ep}`) ?? [];
          list.push(stageIdx);
          executedBySession.set(`${sName}@${ep}`, list);
          return { exitCode: 0, stdout: `__MEV_COLAB_EXIT__=0 stage=${stageIdx}\n`, stderr: "" };
        }
        if (args.includes("download")) {
          const localGz = args[args.length - 1]!;
          const gz = zlib.gzipSync(
            Buffer.from(
              JSON.stringify({
                ok: true,
                hardware: { gpu: null, cpus: 8, ramGiB: 51.0 },
                results: [{ ok: true }],
              }),
            ),
          );
          await fsp.writeFile(localGz, gz);
          return { exitCode: 0, stdout: "Downloaded\n", stderr: "" };
        }
        throw new Error(`Unexpected CLI call: ${args.join(" ")}`);
      },
    };

    const prevPool = process.env.MEV_COLAB_POOL_SIZE;
    process.env.MEV_COLAB_POOL_SIZE = "4";
    try {
      setColabCliTransportForTest(transport);
      const tasks = Array.from({ length: 8 * 16 }, (_, idx) => ({ id: idx }));
      const jobRes = await runColabA100DqlJob({
        payload: {
          kind: "worker-batches",
          name: "warm-pool-midjob-hot-attach",
          workerInit: {},
          tasks,
          stageBatchLimit: 16,
        },
        getGcsToken: () => "tok-secret-warm-pool-hot-attach",
        config: {
          warmPoolStatePath: stateFile,
          minWarmPoolReady: 1,
          warmPoolRescanIntervalMs: 15,
        },
      });
      assert.equal(jobRes.stages.length, 8, "all 8 stages must complete");
      // Initial bundle uploads (old1, good2), followed by hot-attach uploads ONLY after bootstrapped (new1, good3)
      assert.deepEqual(
        bundleUploadEvents.filter((e) => e === "mev-pool-use4-1@m-hm-use4b0-old1"),
        ["mev-pool-use4-1@m-hm-use4b0-old1"],
        "retired endpoint old1 must NEVER be re-attached",
      );
      assert(
        bundleUploadEvents.includes("mev-pool-use4-1@m-hm-use4b0-new1"),
        `replaced slot 1 new1 must be hot-attached mid-job; uploads=${bundleUploadEvents.join(", ")}`,
      );
      assert(
        bundleUploadEvents.includes("mev-pool-use4-3@m-hm-use4b0-good3"),
        `newly ready slot 3 good3 must be hot-attached mid-job; uploads=${bundleUploadEvents.join(", ")}`,
      );
      assert.equal(
        executedBySession.get("mev-pool-use4-1@m-hm-use4b0-old1"),
        undefined,
        "retired old1 must not execute any further stages",
      );
      const hotAttachedWork =
        (executedBySession.get("mev-pool-use4-1@m-hm-use4b0-new1")?.length ?? 0) +
        (executedBySession.get("mev-pool-use4-3@m-hm-use4b0-good3")?.length ?? 0);
      assert(hotAttachedWork >= 2, `hot-attached sessions must take over queued work (took ${hotAttachedWork} stages)`);
    } finally {
      setColabCliTransportForTest(null);
      if (prevPool === undefined) delete process.env.MEV_COLAB_POOL_SIZE;
      else process.env.MEV_COLAB_POOL_SIZE = prevPool;
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
