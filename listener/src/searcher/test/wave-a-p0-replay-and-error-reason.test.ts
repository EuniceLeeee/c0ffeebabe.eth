import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  appendChildOrderflowEvidenceArgs,
  resolveChildSingleOrderflowIndex,
  resolveLiveRunReleaseLock,
  rewriteDelegatedLiveRunArgs,
  selectReplayOrderflowWindowIndex,
  verifySealedReleaseSha256,
} from "../live-dryrun-replay-cli.js";
import {
  loadLiveRunOrderflowIndex,
  readLiveRunFlightRecorder,
  readLiveRunOrderflowFunnelRecords,
  resolveLiveRunSelection,
  resolveOrderflowJournalDirForRun,
  type ResolvedLiveRunInfo,
} from "../live-run-victim-selector.js";
import {
  loadStateStreamFramesPricedByBlock,
  loadStateStreamPipelineFactsForRun,
} from "../live-run-gap-report.js";
import {
  ORDERFLOW_HEAD_FLAG_SERVO_CONNECTED,
  ORDERFLOW_HEAD_FLAG_STATE_STREAM_TITAN_EU_CONNECTED,
  decodeOrderflowBufferWithStats,
  decodeOrderflowHeadFlags,
  encodeOrderflowRecord,
  indexOrderflowWindowFile,
  orderflowSegmentBaseBlock,
  orderflowSegmentFileName,
  type OrderflowJournalRecord,
} from "../orderflow/observed-orderflow-journal.js";
import { Interface } from "ethers";
import { evaluateReplayOrderflowEvidence } from "../orderflow/orderflow-evidence.js";
import { sqlDirectionId } from "../sql-edge-price-index.js";
import { GENERATED_PRODUCTION_FAMILY_ENTRIES } from "../generated/production-family-entries.generated.js";
import {
  fundingBindingsFromCall,
  selectorFundingInstanceKey,
  type SelectorNativeFundingDefinition,
} from "../venues/selector-native-funding-definition.js";
import { selectorAssetOfferKey } from "../venues/selector-execution-keys.js";
import { BackrunOverlayGraph, type NativeJointGraphSession } from "../backrun/backrun-overlay-graph.js";
import {
  VictimOverlayEvaluator,
  formatStructuredEvalError,
  type BackrunRouteCompiler,
} from "../backrun/victim-evaluator.js";
import {
  DEFAULT_STATE_STREAM_COARSE_GRID_WETH,
  resolveFrameLifecycleReason,
} from "../runtime/builder-state-stream-trigger.js";
import {
  DEFAULT_BUILDER_STATE_STREAM_URL,
  type BuilderStateStreamSnapshot,
} from "../orderflow/builder-state-stream-source.js";
import { createNativeStateStreamRuntime } from "../simulator/rust-revm-state-bridge.js";
import type { StateStreamRuntimeConfigV15 } from "../simulator/state-stream-contracts.js";
import { deriveEdgeTaxonomy } from "../strategy-taxonomy.js";
import type { TokenEdge } from "../planner/token-graph.js";
import type { BackrunBlockHeader } from "../backrun/types.js";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const SEARCHER_DIR = resolve(__dirname, "..");
const LISTENER_DIR = resolve(__dirname, "../../..");
const REPLAY_CLI_PATH = join(SEARCHER_DIR, "live-dryrun-replay-cli.ts");

const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const POOL_A = "0x1111111111111111111111111111111111111111";
const POOL_B = "0x2222222222222222222222222222222222222222";
const OWNER = "0x3333333333333333333333333333333333333333";
const EXECUTOR = "0x4444444444444444444444444444444444444444";
const E6 = 1_000_000n;
const E18 = 1_000_000_000_000_000_000n;

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });
  return dir;
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function createFakeSealedRelease(
  baseDir: string,
  name: string,
  opts?: {
    readonly cliScript?: string;
    readonly manifestExtra?: Record<string, unknown>;
    readonly omitReleaseJson?: boolean;
  },
): {
  readonly releaseDir: string;
  readonly releaseJsonPath: string;
  readonly releaseSha256?: string;
  readonly cliPath: string;
} {
  const releaseDir = join(baseDir, name);
  const acceptanceDir = join(releaseDir, "acceptance");
  const searcherDir = join(releaseDir, "runtime", "listener", "src", "searcher");
  const venuesDir = join(searcherDir, "venues", "selector-native");
  mkdirSync(acceptanceDir, { recursive: true });
  mkdirSync(venuesDir, { recursive: true });
  symlinkSync(join(LISTENER_DIR, "node_modules"), join(releaseDir, "runtime", "listener", "node_modules"));

  writeFileSync(
    join(acceptanceDir, "activation.json"),
    JSON.stringify({ schemaVersion: 1, release: name }, null, 2) + "\n",
    "utf8",
  );
  const cliPath = join(searcherDir, "live-dryrun-replay-cli.ts");
  const defaultCli = `
// Supports: "replay-mode" "runtime-source" "release-dir"
console.log(JSON.stringify({
  releaseName: ${JSON.stringify(name)},
  argv: process.argv.slice(2),
  delegated: process.env.SEARCHER_RELEASE_RUNTIME_DELEGATED ?? null,
  lockedRunDir: process.env.SEARCHER_LOCKED_LIVE_RUN_DIR ?? null,
}));
`;
  writeFileSync(cliPath, opts?.cliScript ?? defaultCli, "utf8");

  const releaseJsonPath = join(releaseDir, "release.json");
  let releaseSha256: string | undefined;
  if (!opts?.omitReleaseJson) {
    writeFileSync(
      releaseJsonPath,
      JSON.stringify({ schemaVersion: 1, name, commit: `commit-${name}`, ...(opts?.manifestExtra ?? {}) }) + "\n",
      "utf8",
    );
    releaseSha256 = sha256File(releaseJsonPath);
  }
  return { releaseDir, releaseJsonPath, releaseSha256, cliPath };
}

function createFakeLiveRun(
  runsRoot: string,
  runId: string,
  opts: {
    readonly permitStatus: string;
    readonly windowActivated: boolean;
    readonly shadowFiles?: readonly string[];
    readonly request?: Record<string, unknown>;
    readonly profile?: { readonly path: string; readonly data: Record<string, unknown> };
  },
): string {
  const runDir = join(runsRoot, runId);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    join(runDir, "permit.json"),
    JSON.stringify({ status: opts.permitStatus, mode: "backrun", firstTargetBlock: 200, lastTargetBlock: 210 }) + "\n",
    "utf8",
  );
  writeFileSync(
    join(runDir, "window.json"),
    JSON.stringify({ activated: opts.windowActivated, from: 199, to: 209 }) + "\n",
    "utf8",
  );
  if (opts.profile) {
    mkdirSync(dirname(opts.profile.path), { recursive: true });
    writeFileSync(opts.profile.path, JSON.stringify(opts.profile.data) + "\n", "utf8");
  }
  if (opts.request) {
    writeFileSync(join(runDir, "request.json"), JSON.stringify(opts.request) + "\n", "utf8");
  }
  for (const sf of opts.shadowFiles ?? []) {
    writeFileSync(join(runDir, sf), "{}\n", "utf8");
  }
  return runDir;
}

// ============================================================================
// P0-02: Replay package lock single-resolution + releaseSha256 + fail-closed
// ============================================================================

test("P0-02: --live-run latest prefers older windowActivated run A over newer warmup-aborted run B and locks release A", (t) => {
  const base = makeTempDir(t, "wave-a-p002-ab-");
  const runsRoot = join(base, "runs");
  const relA = createFakeSealedRelease(base, "release-A");
  const relB = createFakeSealedRelease(base, "release-B");

  const runA = createFakeLiveRun(runsRoot, "live-20261224-010000-aaa", {
    permitStatus: "stopped",
    windowActivated: true,
    profile: {
      path: join(relA.releaseDir, "profile.json"),
      data: { release: relA.releaseDir, releaseSha256: relA.releaseSha256 },
    },
    request: {
      runId: "live-20261224-010000-aaa",
      profilePath: join(relA.releaseDir, "profile.json"),
      releaseSha256: relA.releaseSha256,
    },
  });

  // Newer run B stopped during warmup (windowActivated=false, no shadows, different release B)
  createFakeLiveRun(runsRoot, "live-20261224-020000-bbb", {
    permitStatus: "stopped",
    windowActivated: false,
    profile: {
      path: join(relB.releaseDir, "profile.json"),
      data: { release: relB.releaseDir, releaseSha256: relB.releaseSha256 },
    },
    request: {
      runId: "live-20261224-020000-bbb",
      profilePath: join(relB.releaseDir, "profile.json"),
      releaseSha256: relB.releaseSha256,
    },
  });

  const lock = resolveLiveRunReleaseLock({
    liveRunSpec: "latest",
    liveRunsRoot: runsRoot,
  });
  assert.equal(lock.resolvedRunDir, resolve(runA));
  assert.equal(lock.runtimeSourceMode, "release");
  assert.equal(lock.releaseDir, resolve(relA.releaseDir));
  assert.equal(lock.expectedReleaseSha256, relA.releaseSha256);
  assert.equal(lock.actualReleaseSha256, relA.releaseSha256);

  const rewritten = rewriteDelegatedLiveRunArgs(
    ["--live-run", "latest", "--live-runs-root", runsRoot, "--gap-report", "--analyze-only"],
    lock.resolvedRunDir!,
    { releaseDir: lock.releaseDir, runtimeSource: "release" },
  );
  assert.ok(!rewritten.includes("latest"), "delegated child args must never forward raw 'latest'");
  const liveRunIdx = rewritten.indexOf("--live-run");
  assert.equal(rewritten[liveRunIdx + 1], resolve(runA));
  assert.equal(rewritten[rewritten.indexOf("--release-dir") + 1], resolve(relA.releaseDir));

  // Also test --live-run=latest equals syntax
  const rewrittenEq = rewriteDelegatedLiveRunArgs(
    ["--live-run=latest", "--gap-report"],
    lock.resolvedRunDir!,
  );
  assert.deepEqual(rewrittenEq, [`--live-run=${resolve(runA)}`, "--gap-report"]);
});

test("P0-02: sudo lookup mode locks run A + release A and verifies releaseSha256", (t) => {
  const base = makeTempDir(t, "wave-a-p002-sudo-");
  const relA = createFakeSealedRelease(base, "release-A-sudo");
  const fakeRunDir = "/opt/mev-cloud/manual-live/runs/live-20261224-010000-sudoA";

  const lock = resolveLiveRunReleaseLock({
    liveRunSpec: "latest",
    liveRunsRoot: "/opt/mev-cloud/manual-live/runs",
    sudoLookup: (spec, root) => {
      assert.equal(spec, "latest");
      assert.equal(root, "/opt/mev-cloud/manual-live/runs");
      return {
        runDir: fakeRunDir,
        candidates: [relA.releaseDir],
        expectedReleaseSha256s: [relA.releaseSha256!],
        hasDeclaredReleaseMetadata: true,
      };
    },
  });
  assert.equal(lock.resolvedRunDir, fakeRunDir);
  assert.equal(lock.releaseDir, resolve(relA.releaseDir));
  assert.equal(lock.actualReleaseSha256, relA.releaseSha256);
});

test("P0-02: tampered release.json or missing release fails closed (never falls back to current or workspace); explicit workspace opt-out works", (t) => {
  const base = makeTempDir(t, "wave-a-p002-failclosed-");
  const runsRoot = join(base, "runs");
  const relA = createFakeSealedRelease(base, "release-A");
  const relCurrent = createFakeSealedRelease(base, "release-current");
  symlinkSync(relCurrent.releaseDir, join(base, "current"));

  const runTampered = createFakeLiveRun(runsRoot, "live-20261224-030000-tampered", {
    permitStatus: "stopped",
    windowActivated: true,
    request: {
      releaseDir: relA.releaseDir,
      releaseSha256: relA.releaseSha256,
    },
  });

  // Tamper release.json after recording releaseSha256
  writeFileSync(relA.releaseJsonPath, JSON.stringify({ schemaVersion: 1, tampered: true }) + "\n", "utf8");

  assert.throws(
    () => verifySealedReleaseSha256(relA.releaseDir, relA.releaseSha256),
    /release\.json sha256 mismatch/,
  );

  assert.throws(
    () =>
      resolveLiveRunReleaseLock({
        liveRunSpec: runTampered,
        liveRunsRoot: runsRoot,
      }),
    /release\.json sha256 mismatch/,
  );

  // Explicit --runtime-source workspace diagnostic opt-out must succeed
  const wsLock = resolveLiveRunReleaseLock({
    liveRunSpec: runTampered,
    liveRunsRoot: runsRoot,
    explicitRuntimeSource: "workspace",
  });
  assert.equal(wsLock.runtimeSourceMode, "workspace");
  assert.equal(wsLock.releaseDir, undefined);
  assert.equal(wsLock.resolvedRunDir, resolve(runTampered));

  // Missing sealed release directory fails closed instead of falling back to workspace/current
  const runMissingRel = createFakeLiveRun(runsRoot, "live-20261224-040000-missing", {
    permitStatus: "stopped",
    windowActivated: true,
    request: {
      releaseDir: join(base, "deleted-release-dir"),
      releaseSha256: relCurrent.releaseSha256,
    },
  });
  assert.throws(
    () =>
      resolveLiveRunReleaseLock({
        liveRunSpec: runMissingRel,
        liveRunsRoot: runsRoot,
      }),
    /Failed to lock sealed release package.*refusing fallback/i,
  );
});

test("P0-02: real CLI subprocess delegates --live-run latest to release A with absolute runDir and fails closed on sha256 mismatch", async (t) => {
  const base = makeTempDir(t, "wave-a-p002-cli-");
  const runsRoot = join(base, "runs");
  const relA = createFakeSealedRelease(base, "release-A-e2e");
  const relB = createFakeSealedRelease(base, "release-B-e2e", {
    cliScript: `throw new Error("WRONG RELEASE B EXECUTED");`,
  });

  const runA = createFakeLiveRun(runsRoot, "live-20261224-010000-realA", {
    permitStatus: "stopped",
    windowActivated: true,
    profile: {
      path: join(relA.releaseDir, "profile.json"),
      data: { release: relA.releaseDir, releaseSha256: relA.releaseSha256 },
    },
    request: {
      runId: "live-20261224-010000-realA",
      profilePath: join(relA.releaseDir, "profile.json"),
      releaseSha256: relA.releaseSha256,
    },
  });
  createFakeLiveRun(runsRoot, "live-20261224-020000-warmupB", {
    permitStatus: "stopped",
    windowActivated: false,
    profile: {
      path: join(relB.releaseDir, "profile.json"),
      data: { release: relB.releaseDir, releaseSha256: relB.releaseSha256 },
    },
    request: {
      runId: "live-20261224-020000-warmupB",
      profilePath: join(relB.releaseDir, "profile.json"),
      releaseSha256: relB.releaseSha256,
    },
  });

  const cleanEnv = { ...process.env };
  delete cleanEnv.SEARCHER_RELEASE_RUNTIME_DELEGATED;
  delete cleanEnv.SEARCHER_LOCKED_LIVE_RUN_DIR;
  delete cleanEnv.SEARCHER_DELEGATED_RELEASE_DIR;

  const { stdout } = await execFileAsync(
    process.execPath,
    ["--import", "tsx", REPLAY_CLI_PATH, "--live-run", "latest", "--live-runs-root", runsRoot],
    { cwd: LISTENER_DIR, env: cleanEnv, timeout: 30_000 },
  );
  const childPayload = JSON.parse(stdout.trim()) as {
    releaseName: string;
    argv: string[];
    delegated: string | null;
    lockedRunDir: string | null;
  };
  assert.equal(childPayload.releaseName, "release-A-e2e");
  assert.equal(childPayload.delegated, "1");
  assert.equal(childPayload.lockedRunDir, resolve(runA));
  assert.ok(!childPayload.argv.includes("latest"), "child CLI must not receive raw 'latest'");
  assert.equal(childPayload.argv[childPayload.argv.indexOf("--live-run") + 1], resolve(runA));

  // Tamper release-A's release.json -> real CLI subprocess MUST fail closed (non-zero exit)
  writeFileSync(relA.releaseJsonPath, JSON.stringify({ schemaVersion: 1, tampered: "yes" }) + "\n", "utf8");
  await assert.rejects(
    execFileAsync(
      process.execPath,
      ["--import", "tsx", REPLAY_CLI_PATH, "--live-run", "latest", "--live-runs-root", runsRoot],
      { cwd: LISTENER_DIR, env: cleanEnv, timeout: 30_000 },
    ),
    (err: unknown) => {
      const e = err as { code?: number; stderr?: string };
      assert.notEqual(e.code, 0);
      assert.match(String(e.stderr ?? ""), /release\.json sha256 mismatch/);
      return true;
    },
  );
});

// ============================================================================
// P0-03: 0700 single-run dir + privilege-matched orderflow-journal existence probe
// ============================================================================

test("P0-03: unreadable 0000/0700 run directory probes orderflow-journal in sudo context instead of falling back to sibling shared journal", (t) => {
  const base = makeTempDir(t, "wave-a-p003-chmod-");
  const runsRoot = join(base, "runs");
  const runDir = join(runsRoot, "live-20261224-050000-priv");
  const localJournal = join(runDir, "orderflow-journal");
  const sharedSibling = join(base, "orderflow-journal");

  mkdirSync(localJournal, { recursive: true });
  mkdirSync(sharedSibling, { recursive: true });

  // Restrict runDir permissions to 0o000 so unprivileged existsSync(localJournal) returns false
  // (mirrors a 0o700 runDir owned by root/live user when replayed by a non-owner via sudo reader).
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  if (!isRoot) {
    chmodSync(runDir, 0o000);
    t.after(() => {
      try {
        chmodSync(runDir, 0o700);
      } catch {
        // best effort
      }
    });
    assert.equal(
      existsSync(localJournal),
      false,
      "unprivileged existsSync(runDir/orderflow-journal) must return false on restricted dir",
    );
  }

  const probedBatches: string[][] = [];
  const chosen = resolveOrderflowJournalDirForRun(runDir, undefined, {
    ...(isRoot ? { isDirReadableDirectly: () => false } : {}),
    probeDirsViaSudo: (dirs) => {
      probedBatches.push([...dirs]);
      return {
        [localJournal]: true,
        [sharedSibling]: true,
      };
    },
  });
  assert.equal(chosen, localJournal, "must select run-local orderflow-journal via sudo probe, not shared sibling");
  assert.equal(probedBatches.length, 1);
  assert.ok(probedBatches[0]!.includes(localJournal));

  // When sudo probe confirms legacy run has NO run-local journal, fallback to shared sibling is allowed.
  const legacyChosen = resolveOrderflowJournalDirForRun(runDir, undefined, {
    ...(isRoot ? { isDirReadableDirectly: () => false } : {}),
    probeDirsViaSudo: () => ({
      [localJournal]: false,
      [sharedSibling]: true,
    }),
  });
  assert.equal(legacyChosen, sharedSibling);

  // When sudo catalog already confirmed hasLocalOrderflowJournal=true, immediately picks localDir.
  const catalogChosen = resolveOrderflowJournalDirForRun(runDir, undefined, {
    usedSudoReader: true,
    hasLocalOrderflowJournal: true,
    probeDirsViaSudo: () => {
      throw new Error("should not re-probe when catalog already confirmed hasLocalOrderflowJournal=true");
    },
  });
  assert.equal(catalogChosen, localJournal);

  // When sudo probe errors on an unreadable 0700 runDir, must fail closed (never silently fall back to shared sibling).
  assert.throws(
    () =>
      resolveOrderflowJournalDirForRun(runDir, undefined, {
        ...(isRoot ? { isDirReadableDirectly: () => false } : {}),
        probeDirsViaSudo: () => {
          throw new Error("sudo -n permission denied");
        },
      }),
    /sudo -n permission denied/,
  );
});

test("P0-03: readLiveRunOrderflowFunnelRecords reads per-run journal instead of polluted sibling shared journal", (t) => {
  const base = makeTempDir(t, "wave-a-p003-funnel-");
  const runsRoot = join(base, "runs");
  const runDir = join(runsRoot, "live-20261224-060000-isolated");
  const localJournal = join(runDir, "orderflow-journal");
  const sharedSibling = join(base, "orderflow-journal");
  mkdirSync(localJournal, { recursive: true });
  mkdirSync(sharedSibling, { recursive: true });

  const localTxHash = "0x" + "aa".repeat(32);
  const sharedTxHash = "0x" + "bb".repeat(32);
  const segFile = orderflowSegmentFileName(orderflowSegmentBaseBlock(199));
  const mkRec = (hash: string): OrderflowJournalRecord => ({
    kind: "tx_admitted",
    seenAtMs: 1_700_000_000_000,
    headBlock: 199,
    source: "servo",
    hash,
    dropReason: "none",
  });
  writeFileSync(join(localJournal, segFile), encodeOrderflowRecord(mkRec(localTxHash)));
  writeFileSync(join(sharedSibling, segFile), encodeOrderflowRecord(mkRec(sharedTxHash)));

  const runInfo: ResolvedLiveRunInfo = {
    runId: "live-20261224-060000-isolated",
    runDir,
    permitStatus: "stopped",
    permitMode: "backrun",
    strategy: "backrun",
    startedAtMs: 1_700_000_000_000,
    endedAtMs: 1_700_000_060_000,
    windowActivated: true,
    windowFromBlock: 199,
    windowToBlock: 205,
    observedMinBlock: 199,
    observedMaxBlock: 205,
    shadowFilesPresent: [],
    hasLocalOrderflowJournal: true,
    selector: "explicit",
    usedSudoReader: true,
  };

  const res = readLiveRunOrderflowFunnelRecords({
    runInfo,
    fromBlock: 200,
    toBlock: 202,
  });
  assert.equal(res.journalDir, localJournal);
  assert.deepEqual(
    res.txRecords.map((r) => r.hash),
    [localTxHash],
  );
});

test("P0-03 R2: loadLiveRunOrderflowIndex with runInfo resolves run-local orderflow-journal (direct + 0000/0700 sudo probe) instead of polluted shared sibling", (t) => {
  const base = makeTempDir(t, "wave-a-p003-r2-index-");
  const runsRoot = join(base, "runs");
  const runDir = join(runsRoot, "live-20261224-070000-r2idx");
  const localJournal = join(runDir, "orderflow-journal");
  const sharedSibling = join(base, "orderflow-journal");
  mkdirSync(localJournal, { recursive: true });
  mkdirSync(sharedSibling, { recursive: true });

  const localVictimHash = "0x" + "1a".repeat(32);
  const sharedStaleHash = "0x" + "2b".repeat(32);
  const head199Hash = "0x" + "9c".repeat(32);
  const segFile = orderflowSegmentFileName(orderflowSegmentBaseBlock(199));

  const localRecords: readonly OrderflowJournalRecord[] = [
    {
      kind: "head_observed",
      seenAtMs: 1_700_000_000_000,
      headBlock: 199,
      hash: head199Hash,
      flagsMask: ORDERFLOW_HEAD_FLAG_SERVO_CONNECTED | ORDERFLOW_HEAD_FLAG_STATE_STREAM_TITAN_EU_CONNECTED,
      flags: decodeOrderflowHeadFlags(
        ORDERFLOW_HEAD_FLAG_SERVO_CONNECTED | ORDERFLOW_HEAD_FLAG_STATE_STREAM_TITAN_EU_CONNECTED,
      ),
    },
    {
      kind: "tx_admitted",
      seenAtMs: 1_700_000_000_100,
      headBlock: 199,
      source: "servo",
      hash: localVictimHash,
      dropReason: "none",
    },
    {
      kind: "state_stream_address_observed",
      seenAtMs: 1_700_000_000_200,
      headBlock: 199,
      targetBlock: 200,
      stream: "titan-eu",
      role: "priced",
      address: POOL_A,
    },
  ];
  const sharedRecords: readonly OrderflowJournalRecord[] = [
    {
      kind: "head_observed",
      seenAtMs: 1_700_000_000_000,
      headBlock: 199,
      hash: head199Hash,
      flagsMask: ORDERFLOW_HEAD_FLAG_SERVO_CONNECTED,
      flags: decodeOrderflowHeadFlags(ORDERFLOW_HEAD_FLAG_SERVO_CONNECTED),
    },
    {
      kind: "tx_admitted",
      seenAtMs: 1_700_000_000_100,
      headBlock: 199,
      source: "servo",
      hash: sharedStaleHash,
      dropReason: "none",
    },
    {
      kind: "state_stream_address_observed",
      seenAtMs: 1_700_000_000_200,
      headBlock: 199,
      targetBlock: 200,
      stream: "titan-eu",
      role: "priced",
      address: POOL_B,
    },
  ];

  const localBytes = Buffer.concat(localRecords.map((r) => encodeOrderflowRecord(r)));
  const sharedBytes = Buffer.concat(sharedRecords.map((r) => encodeOrderflowRecord(r)));
  writeFileSync(join(localJournal, segFile), localBytes);
  writeFileSync(join(sharedSibling, segFile), sharedBytes);

  // 1) Direct readable runDir (omitting explicit orderflowJournalDir)
  const directIdx = loadLiveRunOrderflowIndex({
    runInfo: {
      runDir,
      usedSudoReader: false,
      hasLocalOrderflowJournal: true,
    },
    fromBlock: 200,
    toBlock: 200,
  });
  assert.ok(directIdx !== null);
  assert.ok(directIdx.txRecordsByHash.has(localVictimHash), "must load run-local victim tx");
  assert.equal(directIdx.txRecordsByHash.has(sharedStaleHash), false, "must NOT load polluted shared sibling tx");
  const directSsAddrs = (directIdx.stateStreamByTargetBlock.get(200) ?? []).map((o) => o.address);
  assert.deepEqual(directSsAddrs, [POOL_A], "must load run-local state-stream priced address, not shared sibling");

  // 2) Restricted 0000/0700 runDir where unprivileged existsSync(localJournal) === false and sudo probe must run
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  if (!isRoot) {
    chmodSync(runDir, 0o000);
    t.after(() => {
      try {
        chmodSync(runDir, 0o700);
      } catch {
        // best effort
      }
    });
    assert.equal(existsSync(localJournal), false);
  }

  const readDirs: string[] = [];
  const probedDirs: string[][] = [];
  const sudoIdx = loadLiveRunOrderflowIndex({
    runInfo: {
      runDir,
      usedSudoReader: true,
    },
    journalDirOptions: {
      ...(isRoot ? { isDirReadableDirectly: () => false } : {}),
      probeDirsViaSudo: (dirs) => {
        probedDirs.push([...dirs]);
        return {
          [localJournal]: true,
          [sharedSibling]: true,
        };
      },
    },
    readSegments: (jDir) => {
      readDirs.push(jDir);
      const buf = jDir === localJournal ? localBytes : sharedBytes;
      const decoded = decodeOrderflowBufferWithStats(buf);
      return { records: decoded.records, integrity: {} };
    },
    fromBlock: 200,
    toBlock: 200,
  });
  assert.ok(sudoIdx !== null);
  assert.equal(probedDirs.length, 1);
  assert.ok(probedDirs[0]!.includes(localJournal));
  assert.deepEqual(readDirs, [localJournal], "sudo segment reader must target runDir/orderflow-journal");
  assert.ok(sudoIdx.txRecordsByHash.has(localVictimHash));
  assert.equal(sudoIdx.txRecordsByHash.has(sharedStaleHash), false);
  assert.deepEqual(
    (sudoIdx.stateStreamByTargetBlock.get(200) ?? []).map((o) => o.address),
    [POOL_A],
  );
});

test("P0-03 R2: real CLI default --live-run without --orderflow-journal-dir populates liveRunOrderflowIndex from runDir/orderflow-journal", async (t) => {
  const base = makeTempDir(t, "wave-a-p003-r2-cli-");
  const runsRoot = join(base, "runs");
  const runDir = join(runsRoot, "live-20261224-080000-defaultof");
  const localJournal = join(runDir, "orderflow-journal");
  const sharedSibling = join(base, "orderflow-journal");
  const readyPoolDir = join(base, "ready-empty");
  const outDir = join(base, "out");
  mkdirSync(localJournal, { recursive: true });
  mkdirSync(sharedSibling, { recursive: true });
  mkdirSync(readyPoolDir, { recursive: true });

  const victimHash = "0x" + "55".repeat(32);
  const staleSharedHash = "0x" + "66".repeat(32);
  const block199Hash = "0x" + "91".repeat(32);
  const block200Hash = "0x" + "92".repeat(32);

  writeFileSync(
    join(runDir, "permit.json"),
    JSON.stringify({ status: "stopped", mode: "backrun", firstTargetBlock: 200, lastTargetBlock: 200 }) + "\n",
    "utf8",
  );
  writeFileSync(
    join(runDir, "window.json"),
    JSON.stringify({ activated: true, from: 199, to: 199 }) + "\n",
    "utf8",
  );
  writeFileSync(
    join(runDir, "backrun-shadow.jsonl"),
    JSON.stringify({
      ts: "2026-12-24T08:00:00.000Z",
      victimTxHash: victimHash,
      channel: "servo",
      targetBlock: 200,
      wave: 1,
      outcome: "dry_run_logged",
      grossProfitWeth: "5000000",
      coinbaseBidWei: "1000000",
      gasUsed: "200000",
    }) + "\n",
    "utf8",
  );

  const segFile = orderflowSegmentFileName(orderflowSegmentBaseBlock(199));
  // Run-local journal has victimHash admitted at head 199; shared sibling only has unrelated staleSharedHash.
  writeFileSync(
    join(localJournal, segFile),
    Buffer.concat([
      encodeOrderflowRecord({
        kind: "head_observed",
        seenAtMs: 1_700_000_000_000,
        headBlock: 199,
        hash: block199Hash,
        flagsMask: ORDERFLOW_HEAD_FLAG_SERVO_CONNECTED | ORDERFLOW_HEAD_FLAG_STATE_STREAM_TITAN_EU_CONNECTED,
      flags: decodeOrderflowHeadFlags(
        ORDERFLOW_HEAD_FLAG_SERVO_CONNECTED | ORDERFLOW_HEAD_FLAG_STATE_STREAM_TITAN_EU_CONNECTED,
      ),
      }),
      encodeOrderflowRecord({
        kind: "tx_admitted",
        seenAtMs: 1_700_000_000_100,
        headBlock: 199,
        source: "servo",
        hash: victimHash,
        dropReason: "none",
      }),
    ]),
  );
  writeFileSync(
    join(sharedSibling, segFile),
    Buffer.concat([
      encodeOrderflowRecord({
        kind: "head_observed",
        seenAtMs: 1_700_000_000_000,
        headBlock: 199,
        hash: block199Hash,
        flagsMask: ORDERFLOW_HEAD_FLAG_SERVO_CONNECTED,
      flags: decodeOrderflowHeadFlags(ORDERFLOW_HEAD_FLAG_SERVO_CONNECTED),
      }),
      encodeOrderflowRecord({
        kind: "tx_admitted",
        seenAtMs: 1_700_000_000_100,
        headBlock: 199,
        source: "servo",
        hash: staleSharedHash,
        dropReason: "none",
      }),
    ]),
  );

  const victimTx = {
    hash: victimHash,
    from: OWNER,
    to: POOL_A,
    nonce: "0x1",
    value: "0x0",
    input: "0x022c0d9f",
    gas: "0x5208",
    gasPrice: "0x3b9aca00",
    transactionIndex: "0x0",
    blockNumber: "0xc8",
    blockHash: block200Hash,
  };
  const victimReceipt = {
    transactionHash: victimHash,
    transactionIndex: "0x0",
    blockNumber: "0xc8",
    blockHash: block200Hash,
    from: OWNER,
    to: POOL_A,
    status: "0x1",
    gasUsed: "0x5208",
    effectiveGasPrice: "0x3b9aca00",
    logs: [],
  };

  const server = createHttpServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const handle = (rpc: { id: unknown; method: string; params?: unknown[] }) => {
        const respond = (result: unknown) => ({ jsonrpc: "2.0", id: rpc.id, result });
        switch (rpc.method) {
          case "eth_chainId":
            return respond("0x1");
          case "eth_blockNumber":
            return respond("0xca");
          case "eth_getTransactionReceipt":
            return respond(String(rpc.params?.[0] ?? "").toLowerCase() === victimHash ? victimReceipt : null);
          case "eth_getTransactionByHash":
            return respond(String(rpc.params?.[0] ?? "").toLowerCase() === victimHash ? victimTx : null);
          case "eth_getBlockReceipts":
            return respond([victimReceipt]);
          case "eth_getBlockByNumber": {
            const tag = String(rpc.params?.[0] ?? "").toLowerCase();
            if (tag === "0xc7") {
              return respond({
                number: "0xc7",
                hash: block199Hash,
                parentHash: "0x" + "90".repeat(32),
                timestamp: "0x67000000",
                baseFeePerGas: "0x3b9aca00",
                gasLimit: "0x1c9c380",
                miner: "0x" + "99".repeat(20),
                transactions: [],
              });
            }
            return respond({
              number: "0xc8",
              hash: block200Hash,
              parentHash: block199Hash,
              timestamp: "0x6700000c",
              baseFeePerGas: "0x3b9aca00",
              gasLimit: "0x1c9c380",
              miner: "0x" + "99".repeat(20),
              transactions: rpc.params?.[1] === true ? [victimTx] : [victimHash],
            });
          }
          case "debug_traceBlockByNumber":
            return respond([{ txHash: victimHash, result: { from: OWNER, to: POOL_A, type: "CALL", input: "0x" } }]);
          case "debug_traceTransaction":
            return respond({ from: OWNER, to: POOL_A, type: "CALL", input: "0x" });
          default:
            return respond(null);
        }
      };
      const parsed = JSON.parse(body);
      const reply = Array.isArray(parsed) ? parsed.map(handle) : handle(parsed);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(reply));
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  t.after(() => {
    server.close();
  });
  const addr = server.address();
  assert(addr && typeof addr === "object");

  const cleanEnv: NodeJS.ProcessEnv = { ...process.env, SEARCHER_DRY_RUN: "1", SEARCHER_BLOCKSCAN_SUBMIT: "0" };
  delete cleanEnv.SEARCHER_RELEASE_RUNTIME_DELEGATED;
  delete cleanEnv.SEARCHER_LOCKED_LIVE_RUN_DIR;
  delete cleanEnv.SEARCHER_DELEGATED_RELEASE_DIR;

  // Critically: omit --orderflow-journal-dir so CLI MUST resolve runDir/orderflow-journal via runInfo!
  await execFileAsync(
    process.execPath,
    [
      "--import",
      "tsx",
      REPLAY_CLI_PATH,
      "--live-run",
      runDir,
      "--live-runs-root",
      runsRoot,
      "--victim-mode",
      "bundled",
      "--max-replays",
      "0",
      "--no-auto-build-ready",
      "--no-shared-live-state",
      "--no-state-stream-replay",
      "--ready-pool-dir",
      readyPoolDir,
      "--out-dir",
      outDir,
      "--rpc-url",
      `http://127.0.0.1:${addr.port}`,
    ],
    { cwd: LISTENER_DIR, env: cleanEnv, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 },
  );

  const summary = JSON.parse(readFileSync(join(outDir, "summary.json"), "utf8")) as {
    orderflowVisibilityCounts?: Record<string, number>;
  };
  const report = JSON.parse(readFileSync(join(outDir, "replay-analysis-report.json"), "utf8")) as {
    transactions?: Array<{ shadowVictimTxHash?: string; orderflowVisibility?: { status?: string } | null }>;
  };
  assert.equal(
    summary.orderflowVisibilityCounts?.SEEN_ADMITTED,
    1,
    `expected CLI liveRunOrderflowIndex to read runDir/orderflow-journal (SEEN_ADMITTED=1), got ${JSON.stringify(summary.orderflowVisibilityCounts)}`,
  );
  assert.equal(report.transactions?.[0]?.shadowVictimTxHash, victimHash);
  assert.equal(report.transactions?.[0]?.orderflowVisibility?.status, "SEEN_ADMITTED");
});

test("P0-03 R3: shared snapshot conflicting window.bin vs run-local orderflow-journal — parent precedence, child arg propagation, and child single-replay isolation", (t) => {
  const base = makeTempDir(t, "wave-a-p003-r3-precedence-");
  const runsRoot = join(base, "runs");
  const runDir = join(runsRoot, "live-20261224-090000-r3");
  const localJournal = join(runDir, "orderflow-journal");
  const sharedSeedStateDir = join(base, "shared-snapshot-state");
  const sharedOrderflowDir = join(sharedSeedStateDir, "orderflow");
  mkdirSync(localJournal, { recursive: true });
  mkdirSync(sharedOrderflowDir, { recursive: true });

  const victimHash = "0x" + "77".repeat(32);
  const block199Hash = "0x" + "93".repeat(32);
  const segFile = orderflowSegmentFileName(orderflowSegmentBaseBlock(199));

  // Run-local journal says tx_admitted; shared snapshot window.bin says tx_filtered_drop for the EXACT same tx!
  writeFileSync(
    join(localJournal, segFile),
    Buffer.concat([
      encodeOrderflowRecord({
        kind: "head_observed",
        seenAtMs: 1_700_000_000_000,
        headBlock: 199,
        hash: block199Hash,
        flagsMask: ORDERFLOW_HEAD_FLAG_SERVO_CONNECTED,
        flags: decodeOrderflowHeadFlags(ORDERFLOW_HEAD_FLAG_SERVO_CONNECTED),
      }),
      encodeOrderflowRecord({
        kind: "tx_admitted",
        seenAtMs: 1_700_000_000_100,
        headBlock: 199,
        source: "servo",
        hash: victimHash,
        dropReason: "none",
      }),
    ]),
  );

  const sharedWindowBin = join(sharedOrderflowDir, "window.bin");
  writeFileSync(
    sharedWindowBin,
    Buffer.concat([
      encodeOrderflowRecord({
        kind: "head_observed",
        seenAtMs: 1_700_000_000_000,
        headBlock: 199,
        hash: block199Hash,
        flagsMask: ORDERFLOW_HEAD_FLAG_SERVO_CONNECTED,
        flags: decodeOrderflowHeadFlags(ORDERFLOW_HEAD_FLAG_SERVO_CONNECTED),
      }),
      encodeOrderflowRecord({
        kind: "tx_filtered_drop",
        seenAtMs: 1_700_000_000_100,
        headBlock: 199,
        source: "servo",
        hash: victimHash,
        dropReason: "unmatched_address",
      }),
    ]),
  );

  const liveRunIdx = loadLiveRunOrderflowIndex({
    runInfo: { runDir, usedSudoReader: false, hasLocalOrderflowJournal: true },
    fromBlock: 200,
    toBlock: 200,
  });
  const sharedPkgIdx = indexOrderflowWindowFile(sharedWindowBin);
  assert.ok(liveRunIdx !== null && sharedPkgIdx !== null);

  // Confirm the two sources give opposite visibility results for the exact same tx
  const visLocal = evaluateReplayOrderflowEvidence({
    triageRecord: null,
    windowIndex: liveRunIdx,
    victimHashOverride: victimHash,
    targetBlockOverride: 200,
  });
  const visShared = evaluateReplayOrderflowEvidence({
    triageRecord: null,
    windowIndex: sharedPkgIdx,
    victimHashOverride: victimHash,
    targetBlockOverride: 200,
  });
  assert.equal(visLocal?.status, "SEEN_ADMITTED");
  assert.equal(visShared?.status, "SEEN_DROPPED_BY_ADMISSION");

  // 1) Parent precedence under --live-run: run-local journal wins over conflicting shared snapshot window!
  const parentSelected = selectReplayOrderflowWindowIndex({
    isLiveRunMode: true,
    standaloneOrderflowIndex: null,
    liveRunOrderflowIndex: liveRunIdx,
    pkgOrderflowIndex: sharedPkgIdx,
  });
  assert.equal(parentSelected, liveRunIdx);
  assert.equal(
    evaluateReplayOrderflowEvidence({
      triageRecord: null,
      windowIndex: parentSelected,
      victimHashOverride: victimHash,
      targetBlockOverride: 200,
    })?.status,
    "SEEN_ADMITTED",
  );

  // 2) Even if run-local journal legitimately has 0 records for a block (liveRunOrderflowIndex === null),
  //    --live-run must NEVER backfill from an unverified shared snapshot window.bin!
  assert.equal(
    selectReplayOrderflowWindowIndex({
      isLiveRunMode: true,
      standaloneOrderflowIndex: null,
      liveRunOrderflowIndex: null,
      pkgOrderflowIndex: sharedPkgIdx,
    }),
    null,
  );

  // 3) Control: non---live-run mode preserves pkgOrderflowIndex fallback cleanly
  assert.equal(
    selectReplayOrderflowWindowIndex({
      isLiveRunMode: false,
      standaloneOrderflowIndex: null,
      liveRunOrderflowIndex: null,
      pkgOrderflowIndex: sharedPkgIdx,
    }),
    sharedPkgIdx,
  );

  // 4) Parent -> child replay arg propagation forwards resolved run-local orderflow-journal dir
  const childArgs: string[] = ["--target-block", "200", "--backrun-victim-tx", victimHash];
  appendChildOrderflowEvidenceArgs(childArgs, {
    resolvedLiveRunJournalDir: localJournal,
  });
  assert.ok(childArgs.includes("--orderflow-journal-dir"));
  assert.equal(childArgs[childArgs.indexOf("--orderflow-journal-dir") + 1], localJournal);

  // 5) Child single-tx replay uses the propagated --orderflow-journal-dir (SEEN_ADMITTED),
  //    NEVER the conflicting stateDir/orderflow/window.bin (SEEN_FILTERED_DROP) — even on empty blocks!
  const childResolvedIdx = resolveChildSingleOrderflowIndex({
    explicitOrderflowJournalDir: localJournal,
    loadExplicitIndex: () =>
      loadLiveRunOrderflowIndex({
        orderflowJournalDir: localJournal,
        fromBlock: 200,
        toBlock: 200,
      }),
    loadSnapshotWindowIndex: () => sharedPkgIdx,
  });
  assert.equal(
    evaluateReplayOrderflowEvidence({
      triageRecord: null,
      windowIndex: childResolvedIdx,
      victimHashOverride: victimHash,
      targetBlockOverride: 200,
    })?.status,
    "SEEN_ADMITTED",
  );
  // Empty run-local block (block 320 is in segment-320.bin, absent from localJournal) must NOT fall back to conflicting window.bin
  const childEmptyBlockIdx = resolveChildSingleOrderflowIndex({
    explicitOrderflowJournalDir: localJournal,
    loadExplicitIndex: () =>
      loadLiveRunOrderflowIndex({
        orderflowJournalDir: localJournal,
        fromBlock: 320,
        toBlock: 320,
      }),
    loadSnapshotWindowIndex: () => sharedPkgIdx,
  });
  assert.equal(childEmptyBlockIdx, null);
  // Observed-victims summary `hasOrderflowJournal` derives solely from resolved `winIdx.headByBlock.has(targetBlock - 1)`
  assert.equal(childResolvedIdx!.headByBlock.has(200 - 1), true);
  const emptyWinIdx = childEmptyBlockIdx as typeof childResolvedIdx;
  assert.equal(emptyWinIdx?.headByBlock.has(320 - 1) ?? false, false);
});

test("P0-03 R3: real CLI with active conflicting shared seed-state window.bin uses runDir/orderflow-journal under --live-run while control --shadow-log sees window.bin", async (t) => {
  const base = makeTempDir(t, "wave-a-p003-r3-cli-");
  const runsRoot = join(base, "runs");
  const runDir = join(runsRoot, "live-20261224-100000-r3cli");
  const localJournal = join(runDir, "orderflow-journal");
  const readyDir = join(base, "ready-pkg");
  const sharedSeedStateDir = join(base, "shared-seed-state");
  const sharedOrderflowDir = join(sharedSeedStateDir, "orderflow");
  const readyPoolDir = join(base, "ready-pool-empty");
  const outLiveRun = join(base, "out-live-run");
  const outShadowControl = join(base, "out-shadow-control");
  mkdirSync(localJournal, { recursive: true });
  mkdirSync(readyDir, { recursive: true });
  mkdirSync(sharedOrderflowDir, { recursive: true });
  mkdirSync(readyPoolDir, { recursive: true });

  const victimHash = "0x" + "88".repeat(32);
  const block199Hash = "0x" + "94".repeat(32);
  const block200Hash = "0x" + "95".repeat(32);

  // Minimal valid sql-live-input/v2 covering blocks 190..199 (< txBlock 200, forward-causal!)
  // so selectReadyFromPool(200) binds COVERED pkg + conflicting sharedSeedStateDir!
  const edgeBase = {
    chainId: 1 as const,
    selector: "0x022c0d9f",
    poolAddress: POOL_A,
    poolNamespace: null,
    poolId: null,
    tokenIn: WETH,
    tokenInId: null,
    tokenOut: USDC,
    tokenOutId: null,
  };
  const edgeRow = { candidateInstanceKey: sqlDirectionId(edgeBase), ...edgeBase };
  const edgeBuf = Buffer.from(JSON.stringify(edgeRow) + "\n", "utf8");
  const edgeSha = createHash("sha256").update(edgeBuf).digest("hex");
  writeFileSync(join(readyDir, "edges.jsonl"), edgeBuf);
  const manifestBuf = Buffer.from(
    JSON.stringify({
      format: "ready-fixed-edges/v1",
      edgeFile: "edges.jsonl",
      edgeSha256: edgeSha,
      cutoffHash: block199Hash,
      fromBlock: 190,
      toBlock: 199,
      rows: 1,
    }),
    "utf8",
  );
  const manifestSha = createHash("sha256").update(manifestBuf).digest("hex");
  writeFileSync(join(readyDir, "fixed-edge-manifest.json"), manifestBuf);
  const flashMod = GENERATED_PRODUCTION_FAMILY_ENTRIES.find(
    (e) => e.module.selectorFamilyModule.definition.selector === "0xe0232b42",
  )!.module.selectorFamilyModule.definition as unknown as SelectorNativeFundingDefinition;
  const morphoBlue = "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb";
  const flashInput = new Interface(["function flashLoan(address,uint256,bytes)"])
    .encodeFunctionData("flashLoan", [WETH, 1_000_000n, "0x"])
    .toLowerCase();
  const flashBinding = fundingBindingsFromCall(flashMod, 1, { target: morphoBlue, calldata: flashInput })[0]!;
  const flashOfferKey = selectorAssetOfferKey(selectorFundingInstanceKey(flashBinding), { address: flashBinding.asset });
  const fundingBuf = Buffer.from(
    JSON.stringify({
      format: "sql-live-funding/v1",
      chainId: 1,
      window: { fromBlock: 190, toBlock: 199, headHash: block199Hash },
      sourceCoverage: {
        transactions: "1",
        distinctTx: "1",
        firstBlock: 190,
        lastBlock: 199,
        head: block199Hash,
        activeHashes: 10,
        missingTraces: "0",
      },
      rows: [
        {
          offerKey: flashOfferKey,
          asset: WETH,
          provider: morphoBlue,
          selector: "0xe0232b42",
          callback: "0x31f57072",
          block_number: 195,
          block_hash: "0x" + "cc".repeat(32),
          tx_hash: "0x" + "dd".repeat(32),
          transaction_index: 0,
          trace_address: "0",
          callback_path: "0,0",
          input: flashInput,
          observations: 1,
        },
      ],
      failures: [],
    }),
    "utf8",
  );
  const fundingSha = createHash("sha256").update(fundingBuf).digest("hex");
  writeFileSync(join(readyDir, "funding.json"), fundingBuf);
  writeFileSync(
    join(readyDir, "sql-live-input.json"),
    JSON.stringify({
      format: "sql-live-input/v2",
      chainId: 1,
      swaps: {
        manifest: "fixed-edge-manifest.json",
        manifestSha256: manifestSha,
        edgeSha256: edgeSha,
        fromBlock: 190,
        toBlock: 199,
        cutoffHash: block199Hash,
        rows: 1,
      },
      funding: { path: "funding.json", sha256: fundingSha },
    }),
    "utf8",
  );

  // Conflicting shared snapshot window.bin says tx_filtered_drop for victimHash
  writeFileSync(
    join(sharedOrderflowDir, "window.bin"),
    Buffer.concat([
      encodeOrderflowRecord({
        kind: "head_observed",
        seenAtMs: 1_700_000_000_000,
        headBlock: 199,
        hash: block199Hash,
        flagsMask: ORDERFLOW_HEAD_FLAG_SERVO_CONNECTED,
        flags: decodeOrderflowHeadFlags(ORDERFLOW_HEAD_FLAG_SERVO_CONNECTED),
      }),
      encodeOrderflowRecord({
        kind: "tx_filtered_drop",
        seenAtMs: 1_700_000_000_100,
        headBlock: 199,
        source: "servo",
        hash: victimHash,
        dropReason: "unmatched_address",
      }),
    ]),
  );

  // Run-local journal says tx_admitted for the exact same victimHash
  const segFile = orderflowSegmentFileName(orderflowSegmentBaseBlock(199));
  writeFileSync(
    join(localJournal, segFile),
    Buffer.concat([
      encodeOrderflowRecord({
        kind: "head_observed",
        seenAtMs: 1_700_000_000_000,
        headBlock: 199,
        hash: block199Hash,
        flagsMask: ORDERFLOW_HEAD_FLAG_SERVO_CONNECTED,
        flags: decodeOrderflowHeadFlags(ORDERFLOW_HEAD_FLAG_SERVO_CONNECTED),
      }),
      encodeOrderflowRecord({
        kind: "tx_admitted",
        seenAtMs: 1_700_000_000_100,
        headBlock: 199,
        source: "servo",
        hash: victimHash,
        dropReason: "none",
      }),
    ]),
  );

  writeFileSync(
    join(runDir, "permit.json"),
    JSON.stringify({ status: "stopped", mode: "backrun", firstTargetBlock: 200, lastTargetBlock: 200 }) + "\n",
    "utf8",
  );
  writeFileSync(
    join(runDir, "window.json"),
    JSON.stringify({ activated: true, from: 199, to: 199 }) + "\n",
    "utf8",
  );
  const shadowPath = join(runDir, "backrun-shadow.jsonl");
  writeFileSync(
    shadowPath,
    JSON.stringify({
      ts: "2026-12-24T10:00:00.000Z",
      victimTxHash: victimHash,
      channel: "servo",
      targetBlock: 200,
      wave: 1,
      outcome: "dry_run_logged",
      grossProfitWeth: "5000000",
      coinbaseBidWei: "1000000",
      gasUsed: "200000",
    }) + "\n",
    "utf8",
  );

  const victimTx = {
    hash: victimHash,
    from: OWNER,
    to: POOL_A,
    nonce: "0x1",
    value: "0x0",
    input: "0x022c0d9f",
    gas: "0x5208",
    gasPrice: "0x3b9aca00",
    transactionIndex: "0x0",
    blockNumber: "0xc8",
    blockHash: block200Hash,
  };
  const victimReceipt = {
    transactionHash: victimHash,
    transactionIndex: "0x0",
    blockNumber: "0xc8",
    blockHash: block200Hash,
    from: OWNER,
    to: POOL_A,
    status: "0x1",
    gasUsed: "0x5208",
    effectiveGasPrice: "0x3b9aca00",
    logs: [],
  };

  const server = createHttpServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const handle = (rpc: { id: unknown; method: string; params?: unknown[] }) => {
        const respond = (result: unknown) => ({ jsonrpc: "2.0", id: rpc.id, result });
        switch (rpc.method) {
          case "eth_chainId":
            return respond("0x1");
          case "eth_blockNumber":
            return respond("0xca");
          case "eth_getTransactionReceipt":
            return respond(String(rpc.params?.[0] ?? "").toLowerCase() === victimHash ? victimReceipt : null);
          case "eth_getTransactionByHash":
            return respond(String(rpc.params?.[0] ?? "").toLowerCase() === victimHash ? victimTx : null);
          case "eth_getBlockReceipts":
            return respond([victimReceipt]);
          case "eth_getBlockByNumber": {
            const tag = String(rpc.params?.[0] ?? "").toLowerCase();
            if (tag === "0xc7") {
              return respond({
                number: "0xc7",
                hash: block199Hash,
                parentHash: "0x" + "90".repeat(32),
                timestamp: "0x67000000",
                baseFeePerGas: "0x3b9aca00",
                gasLimit: "0x1c9c380",
                miner: "0x" + "99".repeat(20),
                transactions: [],
              });
            }
            return respond({
              number: "0xc8",
              hash: block200Hash,
              parentHash: block199Hash,
              timestamp: "0x6700000c",
              baseFeePerGas: "0x3b9aca00",
              gasLimit: "0x1c9c380",
              miner: "0x" + "99".repeat(20),
              transactions: rpc.params?.[1] === true ? [victimTx] : [victimHash],
            });
          }
          case "debug_traceBlockByNumber":
            return respond([{ txHash: victimHash, result: { from: OWNER, to: POOL_A, type: "CALL", input: "0x" } }]);
          case "debug_traceTransaction":
            return respond({ from: OWNER, to: POOL_A, type: "CALL", input: "0x" });
          default:
            return respond(null);
        }
      };
      const parsed = JSON.parse(body);
      const reply = Array.isArray(parsed) ? parsed.map(handle) : handle(parsed);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(reply));
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  t.after(() => {
    server.close();
  });
  const addr = server.address();
  assert(addr && typeof addr === "object");

  const cleanEnv: NodeJS.ProcessEnv = { ...process.env, SEARCHER_DRY_RUN: "1", SEARCHER_BLOCKSCAN_SUBMIT: "0" };
  delete cleanEnv.SEARCHER_RELEASE_RUNTIME_DELEGATED;
  delete cleanEnv.SEARCHER_LOCKED_LIVE_RUN_DIR;
  delete cleanEnv.SEARCHER_DELEGATED_RELEASE_DIR;

  const commonFlags = [
    "--ready-dir",
    readyDir,
    "--seed-state-dir",
    sharedSeedStateDir,
    "--ready-pool-dir",
    readyPoolDir,
    "--max-replays",
    "0",
    "--no-auto-build-ready",
    "--no-state-stream-replay",
    "--rpc-url",
    `http://127.0.0.1:${addr.port}`,
  ];

  // A) --live-run WITHOUT --no-shared-live-state and WITHOUT --orderflow-journal-dir:
  //    MUST prefer runDir/orderflow-journal (SEEN_ADMITTED) over conflicting sharedSeedStateDir/orderflow/window.bin!
  await execFileAsync(
    process.execPath,
    [
      "--import",
      "tsx",
      REPLAY_CLI_PATH,
      "--live-run",
      runDir,
      "--live-runs-root",
      runsRoot,
      "--victim-mode",
      "bundled",
      "--out-dir",
      outLiveRun,
      ...commonFlags,
    ],
    { cwd: LISTENER_DIR, env: cleanEnv, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 },
  );
  const liveSummary = JSON.parse(readFileSync(join(outLiveRun, "summary.json"), "utf8")) as {
    orderflowVisibilityCounts?: Record<string, number>;
  };
  const liveReport = JSON.parse(readFileSync(join(outLiveRun, "replay-analysis-report.json"), "utf8")) as {
    transactions?: Array<{ orderflowVisibility?: { status?: string } | null }>;
  };
  assert.equal(liveSummary.orderflowVisibilityCounts?.SEEN_ADMITTED, 1);
  assert.equal(liveSummary.orderflowVisibilityCounts?.SEEN_DROPPED_BY_ADMISSION, undefined);
  assert.equal(liveReport.transactions?.[0]?.orderflowVisibility?.status, "SEEN_ADMITTED");

  // B) Control: standalone --shadow-log (no --live-run) with the EXACT same sharedSeedStateDir proves
  //    the conflicting window.bin WAS loaded and yields SEEN_DROPPED_BY_ADMISSION when not in --live-run mode!
  await execFileAsync(
    process.execPath,
    [
      "--import",
      "tsx",
      REPLAY_CLI_PATH,
      "--shadow-log",
      shadowPath,
      "--out-dir",
      outShadowControl,
      ...commonFlags,
    ],
    { cwd: LISTENER_DIR, env: cleanEnv, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 },
  );
  const ctrlSummary = JSON.parse(readFileSync(join(outShadowControl, "summary.json"), "utf8")) as {
    orderflowVisibilityCounts?: Record<string, number>;
  };
  assert.equal(
    ctrlSummary.orderflowVisibilityCounts?.SEEN_DROPPED_BY_ADMISSION,
    1,
    `control --shadow-log must observe conflicting window.bin (SEEN_DROPPED_BY_ADMISSION=1), got ${JSON.stringify(ctrlSummary.orderflowVisibilityCounts)}`,
  );
});

// ============================================================================
// P0-06: G5.a rpc_error stage + structured reason end-to-end into JSONL
// ============================================================================

function makeTestEdge(id: string, pool: string, tokenIn: string, tokenOut: string): TokenEdge {
  return {
    canonicalEdgeId: id,
    target: pool,
    instanceKey: pool,
    protocol: "uniswap-v2",
    selector: "0x022c0d9f",
    tokenIn,
    tokenOut,
    slotKind: "swap",
    ...deriveEdgeTaxonomy("swap", undefined),
  } as unknown as TokenEdge;
}

const TEST_FEE_RECIPIENT = "0x" + "99".repeat(20);
const TEST_HEAD: BackrunBlockHeader = Object.freeze({
  number: 26_700_000,
  hash: "0x" + "ab".repeat(32),
  parentHash: "0x" + "cd".repeat(32),
  timestamp: Math.floor(Date.now() / 1000),
  baseFeePerGas: 1_000_000_000n,
  gasLimit: 36_000_000n,
  gasUsed: 15_000_000n,
  prevRandao: "0x" + "11".repeat(32),
});

function makeStateStreamSnapshot(seq: number): BuilderStateStreamSnapshot {
  const now = Date.now();
  return Object.freeze({
    streamName: "titan-eu",
    wsUrl: "wss://example.invalid/ws",
    connectionEpoch: 1,
    seq,
    targetBlock: TEST_HEAD.number + 1,
    targetSlot: null,
    feeRecipient: TEST_FEE_RECIPIENT,
    hasTrustedMetadata: true,
    receivedAtMs: now,
    earliestExpiresAtMs: now + 10_000,
    activeVenueCount: 1,
    venues: Object.freeze([]),
    pricedAddresses: Object.freeze([POOL_A]),
    stateDiffAddresses: Object.freeze([POOL_A]),
    withdrawnAddresses: Object.freeze([]),
    conflictingAddresses: Object.freeze([]),
    mergedStateDiff: Object.freeze({
      [POOL_A]: Object.freeze({
        ["0x" + "00".repeat(31) + "01"]: "0x" + "00".repeat(31) + "02",
      }),
    }),
    stateDiffDigest: "0x" + "22".repeat(32),
    slotCount: 1,
    venueInputDigests: Object.freeze({}),
  });
}

async function runStateStreamFaultScenario(
  t: TestContext,
  opts: {
    readonly faultStage: "r2" | "r3a" | "r3b" | "r2_empty";
    readonly faultError: Error;
  },
): Promise<{
  readonly lifecycleLines: readonly Record<string, unknown>[];
}> {
  const dir = makeTempDir(t, `wave-a-p006-${opts.faultStage}-`);
  const framesPath = join(dir, "state-stream-frames.jsonl");

  const edgeA = makeTestEdge("edge-a", POOL_A, WETH, USDC);
  const edgeB = makeTestEdge("edge-b", POOL_B, USDC, WETH);
  const graph = new BackrunOverlayGraph({
    sessionFactory: () => ({
      resetAndEnumerate: () => ({ cycles: 0 }),
      updateAndEnumerate: () => ({ cycles: 0 }),
      enumerateWithOverlay: () => ({ cycles: 0 }),
      addStandbyEdges: () => 0,
    }),
  });
  const refIn = 20_000_000_000_000_000n;
  graph.applyPricing({
    graph: { edges: [edgeA, edgeB] },
    sourceBlock: TEST_HEAD.number,
    sourceBlockHash: TEST_HEAD.hash,
    generation: 1,
    effectiveMids: {
      source: { number: TEST_HEAD.number, hash: TEST_HEAD.hash, generation: 1 },
      reference: "default",
      complete: true,
      referenceWethInput: refIn,
      wallMs: 0,
      rows: new Map([
        [
          "edge-a",
          {
            edgeId: "edge-a",
            status: "quoted",
            amountIn: refIn,
            amountOut: 55n * E6,
            effectiveMid: Number(55n * E6) / Number(refIn),
            instanceKey: POOL_A,
            tokenIn: WETH,
            tokenOut: USDC,
          },
        ],
        [
          "edge-b",
          {
            edgeId: "edge-b",
            status: "quoted",
            amountIn: 60n * E6,
            amountOut: 25_000_000_000_000_000n,
            effectiveMid: 25_000_000_000_000_000 / Number(60n * E6),
            instanceKey: POOL_B,
            tokenIn: USDC,
            tokenOut: WETH,
          },
        ],
      ]),
    },
  } as never);

  const syntheticCycle = Object.freeze({
    edgeIds: Object.freeze(["edge-a", "edge-b"]),
    profitFactor: 1.12,
    spreadBps: 1200,
    hops: 2,
    flashToken: WETH,
  });
  (graph as unknown as Record<string, unknown>).ensureStandbySlots = () => 0;
  (graph as unknown as Record<string, unknown>).enumerateWithPostVictimOverlayAsync = async () => ({
    candidates: [syntheticCycle],
    elapsedMs: 0.1,
    rustElapsedMs: 0.1,
    seedMs: 0,
    seedDetail: { localMs: 0, endpointMs: 0 },
  });
  (graph as unknown as Record<string, unknown>).enumerateWithPostVictimOverlay = () => ({
    candidates: [syntheticCycle],
    elapsedMs: 0.1,
    rustElapsedMs: 0.1,
    seedMs: 0,
    seedDetail: { localMs: 0, endpointMs: 0 },
  });

  const dummyPlan = {
    routeId: "edge-a->edge-b",
    flashToken: WETH,
    profitToken: WETH,
    amountIn: refIn,
    executeCalldataHex: "0xdeadbeef",
    legs: [],
  };

  const compiler: BackrunRouteCompiler = {
    executorAddress: EXECUTOR,
    ownerAddress: OWNER,
    isEdgeFastReady: () => true,
    isEdgePrepared: () => true,
    compileStartupPrefixInput: (edgeId: string) =>
      edgeId === "edge-a"
        ? ({
            amount: refIn,
            legs: [{ tokenIn: WETH, tokenOut: USDC, pool: POOL_A }],
          } as never)
        : null,
    resolveCycleFlashRotations: (edgeIds) => [
      {
        rotatedEdgeIds: edgeIds,
        flashToken: WETH,
        maxFlashAmount: 10n * E18,
        maxFlashAmountWeth: 10n * E18,
      },
    ],
    compileCycleExecution: ({ edgeIds, amountIn }) => ({
      rotatedEdgeIds: edgeIds,
      flashToken: WETH,
      profitToken: WETH,
      amountIn,
      maxFlashAmount: 10n * E18,
      executeCalldataHex: "0xdeadbeef",
      plan: dummyPlan as never,
    }),
    simulator: {
      simulateStartupPrefixBatch: async () => {
        if (opts.faultStage === "r2" || opts.faultStage === "r2_empty") {
          throw opts.faultError;
        }
        return [
          {
            kind: "success",
            receipts: [{ amountIn: refIn, amountOut: 60n * E6 }],
          },
        ];
      },
      simulateBatch: async (plans: readonly unknown[]) => {
        if (opts.faultStage === "r3a") {
          throw opts.faultError;
        }
        // Return a coarse winner whose grossProfit passes MIN_PHYSICAL_ARB_GAS_FLOOR * baseFee
        // (5e14 wei > ~1.5e14 wei) while its raw batch gasUsed (2_000_000 * 1 gwei = 2e15 wei)
        // exceeds grossProfit so builder-state-stream fast Wave 1 enters R3b thin-margin rescue
        // (`compiler.simulator.simulate(...)`).
        return plans.map(() => ({
          success: true,
          grossProfit: 500_000_000_000_000n,
          gasUsed: 2_000_000n,
          calldata: "0xdeadbeef",
          preProfitTokenBalance: 10n * E18,
        }));
      },
      simulate: async () => {
        if (opts.faultStage === "r3b") {
          throw opts.faultError;
        }
        throw new Error("unexpected simulate call");
      },
      tryLowerProfitablePlan: async () => ({ lowered: false }),
    } as unknown as BackrunRouteCompiler["simulator"],
  };

  const evaluator = new VictimOverlayEvaluator({
    rpc: {
      postSingle: async () => {
        throw new Error("unexpected direct rpc.postSingle");
      },
      postBatch: async () => {
        throw new Error("unexpected direct rpc.postBatch");
      },
    },
    graph,
    classifyVictimLogs: () => ({
      touchedPools: [],
      triggeredEdgeIds: [],
      directPhysicalEdgeIds: [],
      dependencyEdgeIds: [],
    }),
    standingMarkerPath: "/nonexistent-standing-marker",
    routeCompiler: compiler,
    openSolverSearchSession: () =>
      ({
        buildCoarseSchedule: () => [{ amountInRaw: refIn, effectiveWethAmount: refIn }],
        recordEvaluatedCoarseGrid: () => ({ seedAmountRaw: 0n, sortedRawAmounts: [refIn] }),
        getEvaluatedCoarseGrid: () => [refIn],
        selectRefinementPoints: () => [],
        deduplicateBatch: <T>(items: readonly T[]) => ({
          uniqueItems: [...items],
          groupsByUnique: items.map((_, i) => [i]),
        }),
      }) as never,
    coarseGridWeth: [refIn],
    evalBudgetMs: 5_000,
    minNetProfitWei: 1_000_000_000_000n,
    getOwnerAvailableEthWei: async () => 5n * E18,
  });

  const makeFaultRuntimeCfg = (
    dir: string,
    journalPath: string,
    runId: string,
  ): StateStreamRuntimeConfigV15 => ({
    runId,
    chainId: 1,
    enableNetwork: false,
    streams: [
      {
        streamName: "bombora",
        wsUrl: DEFAULT_BUILDER_STATE_STREAM_URL,
        wsHeaders: {},
        feeRecipientSpec: { kind: "default_coinbase" },
        venueTtlMs: 5_000,
        strictWireProtocol: false,
      },
    ],
    multiCyclePackingEnabled: false,
    coarseGridWeth: DEFAULT_STATE_STREAM_COARSE_GRID_WETH,
    requireTrustedMetadataForWave: false,
    slotCutoffGraceMs: 3_500,
    evalTimeoutMs: 5_000,
    minNetProfitWei: "1000000000000",
    authorizedRunDir: dir,
    maxProbeEdges: 64,
    fineTopK: 28,
    watchdogTimeoutMs: 0,
    emitLiveCandidateLogs: false,
    reconnectBaseMs: 500,
    reconnectMaxMs: 15_000,
    handshakeTimeoutMs: 10_000,
    ttlSweepIntervalMs: 500,
    protectedAddresses: [],
    journalBasePath: journalPath,
  });

  const snap = makeStateStreamSnapshot(42);
  const report = await evaluator.evaluateStateOverride({
    streamName: snap.streamName,
    snapshotSeq: snap.seq,
    head: TEST_HEAD,
    stateDiff: snap.mergedStateDiff,
    pricedEdgeIds: ["edge-a"],
    stateDiffEdgeIds: [],
  });

  const lifecycleOutcome = report.outcome === "rpc_error" ? "eval_error" : "unsubmitted";
  const resolvedReason = resolveFrameLifecycleReason({
    lifecycleOutcome,
    stoppedAbort: false,
    evalOutcome: report.outcome,
    errorMessage: report.errorMessage,
    timingsMs: report.timingsMs,
  });

  const nativeRuntime = createNativeStateStreamRuntime(
    makeFaultRuntimeCfg(dir, framesPath, "test-run-p006"),
  );
  nativeRuntime.recordFrameDisposition({
    streamName: snap.streamName,
    connectionEpoch: snap.connectionEpoch,
    seq: snap.seq,
    targetBlock: snap.targetBlock,
    parentBlock: TEST_HEAD.number,
    parentBlockHash: TEST_HEAD.hash,
    lifecycleOutcome,
    evalOutcome: report.outcome,
    ...(resolvedReason ? { reason: resolvedReason } : {}),
    receivedAtMs: snap.receivedAtMs,
    evalMs: report.timingsMs.total,
  });
  nativeRuntime.stop();

  const rawLines = readFileSync(framesPath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  const lifecycleLines = rawLines.filter((r) => r.type === "frame_lifecycle");
  return { lifecycleLines };
}

test("P0-06: R2 simulator fault preserves structured r2:* reason end-to-end in state-stream-frames.jsonl", async (t) => {
  const { lifecycleLines } = await runStateStreamFaultScenario(t, {
    faultStage: "r2",
    faultError: new Error("RUST_REVM_R2_MDBX_READ_FAILED: slot 0x01"),
  });
  assert.equal(lifecycleLines.length, 1);
  const row = lifecycleLines[0]!;
  assert.equal(row.lifecycleOutcome, "eval_error");
  assert.equal(row.evalOutcome, "rpc_error");
  assert.equal(row.reason, "r2:RUST_REVM_R2_MDBX_READ_FAILED: slot 0x01");
});

test("P0-06: R3a coarse solver fault preserves structured r3a:* reason end-to-end in state-stream-frames.jsonl", async (t) => {
  const { lifecycleLines } = await runStateStreamFaultScenario(t, {
    faultStage: "r3a",
    faultError: new Error("RUST_REVM_R3A_WIRE_DECODE_ERROR: truncated frame"),
  });
  assert.equal(lifecycleLines.length, 1);
  const row = lifecycleLines[0]!;
  assert.equal(row.lifecycleOutcome, "eval_error");
  assert.equal(row.evalOutcome, "rpc_error");
  assert.equal(row.reason, "r3a:RUST_REVM_R3A_WIRE_DECODE_ERROR: truncated frame");
});

test("P0-06: R3b final verification fault preserves structured r3b:* reason end-to-end in state-stream-frames.jsonl", async (t) => {
  const { lifecycleLines } = await runStateStreamFaultScenario(t, {
    faultStage: "r3b",
    faultError: new Error("RUST_REVM_R3B_FINAL_VERIFY_FAULT: backend oog"),
  });
  assert.equal(lifecycleLines.length, 1);
  const row = lifecycleLines[0]!;
  assert.equal(row.lifecycleOutcome, "eval_error");
  assert.equal(row.evalOutcome, "rpc_error");
  assert.equal(row.reason, "r3b:RUST_REVM_R3B_FINAL_VERIFY_FAULT: backend oog");
});

test("P0-06: empty fault message and recorder safety net always emit non-empty structured reason on eval_error/rpc_error", async (t) => {
  const { lifecycleLines } = await runStateStreamFaultScenario(t, {
    faultStage: "r2_empty",
    faultError: new Error("   "),
  });
  assert.equal(lifecycleLines.length, 1);
  const row = lifecycleLines[0]!;
  assert.equal(row.lifecycleOutcome, "eval_error");
  assert.equal(row.evalOutcome, "rpc_error");
  assert.equal(typeof row.reason, "string");
  assert.ok((row.reason as string).startsWith("r2:"));
  assert.ok((row.reason as string).length > 3);

  // Direct unit assertions on helpers
  assert.equal(formatStructuredEvalError("r3a", "r3a:ALREADY_TAGGED"), "r3a:ALREADY_TAGGED");
  assert.equal(formatStructuredEvalError("r3b", ""), "r3b:rpc_error_unspecified");
  assert.equal(
    resolveFrameLifecycleReason({
      lifecycleOutcome: "eval_error",
      stoppedAbort: false,
      evalOutcome: "rpc_error",
      timingsMs: { round2: 12, round3a: 4 },
    }),
    "r3a:rpc_error_unspecified",
  );

  // Safety net: resolveFrameLifecycleReason + Rust journal writer always emit non-empty structured reason on eval_error/rpc_error
  const dir = makeTempDir(t, "wave-a-p006-safetynet-");
  const fp = join(dir, "frames.jsonl");
  const fallbackReason = resolveFrameLifecycleReason({
    lifecycleOutcome: "eval_error",
    stoppedAbort: false,
    evalOutcome: "rpc_error",
    errorMessage: "   ",
  });
  assert.equal(fallbackReason, "eval:rpc_error_unspecified");
  const safetyRt = createNativeStateStreamRuntime({
    runId: "test-run-safetynet",
    chainId: 1,
    enableNetwork: false,
    streams: [
      {
        streamName: "titan-eu",
        wsUrl: DEFAULT_BUILDER_STATE_STREAM_URL,
        wsHeaders: {},
        feeRecipientSpec: { kind: "default_coinbase" },
        venueTtlMs: 5_000,
        strictWireProtocol: false,
      },
    ],
    multiCyclePackingEnabled: false,
    coarseGridWeth: DEFAULT_STATE_STREAM_COARSE_GRID_WETH,
    requireTrustedMetadataForWave: false,
    slotCutoffGraceMs: 3_500,
    evalTimeoutMs: 5_000,
    minNetProfitWei: "1000000000000",
    authorizedRunDir: dir,
    maxProbeEdges: 64,
    fineTopK: 28,
    watchdogTimeoutMs: 0,
    emitLiveCandidateLogs: false,
    reconnectBaseMs: 500,
    reconnectMaxMs: 15_000,
    handshakeTimeoutMs: 10_000,
    ttlSweepIntervalMs: 500,
    protectedAddresses: [],
    journalBasePath: fp,
  });
  safetyRt.recordFrameDisposition({
    streamName: "titan-eu",
    connectionEpoch: 1,
    seq: 99,
    targetBlock: 26_700_001,
    lifecycleOutcome: "eval_error",
    evalOutcome: "rpc_error",
    reason: fallbackReason,
  });
  safetyRt.stop();
  const parsed = readFileSync(fp, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .find((r) => r.type === "frame_lifecycle")!;
  assert.equal(parsed.lifecycleOutcome, "eval_error");
  assert.equal(parsed.reason, "eval:rpc_error_unspecified");
});

// ============================================================================
// Wave A+ Hardening: ARCH-07 covers_all_hubs, P0-D4/D5 selector/gap-report/launcher
// ============================================================================

test("Wave A+ ARCH-07: BackrunOverlayGraph keeps warm frozen closure ready on long-tail overlay tokens without triggering rebuild", async () => {
  const LONG_TAIL_TOK = "0x9999999999999999999999999999999999999999";
  let buildSyncCalls = 0;
  let buildAsyncCalls = 0;
  let enumClosureAsyncCalls = 0;

  const mockSession: NativeJointGraphSession = {
    resetAndEnumerate: () => ({}),
    updateAndEnumerate: () => ({}),
    enumerateWithOverlay: () => ({}),
    buildFrozenClosure: (hubs) => {
      buildSyncCalls++;
      return { baseRevision: 1, hubCount: hubs.length, bucketCount: 1, totalPaths: 1, buildMs: 0.1 };
    },
    buildFrozenClosureAsync: async (hubs) => {
      buildAsyncCalls++;
      return { baseRevision: 1, hubCount: hubs.length, bucketCount: 1, totalPaths: 1, buildMs: 0.1 };
    },
    enumerateWithFrozenClosure: () => ({}),
    enumerateWithFrozenClosureAsync: async () => {
      enumClosureAsyncCalls++;
      return { stats: {}, cycles: [] };
    },
  };

  const graph = new BackrunOverlayGraph({ sessionFactory: () => mockSession });
  const refIn = 20_000_000_000_000_000n;
  const edgeA = makeTestEdge("edge-weth-usdc", POOL_A, WETH, USDC);
  const edgeB = makeTestEdge("edge-usdc-weth", POOL_B, USDC, WETH);
  const edgeTail = makeTestEdge(
    "edge-weth-longtail",
    "0x5555555555555555555555555555555555555555",
    WETH,
    LONG_TAIL_TOK,
  );
  const edgeTailReturn = makeTestEdge(
    "edge-longtail-weth",
    "0x6666666666666666666666666666666666666666",
    LONG_TAIL_TOK,
    WETH,
  );

  graph.applyPricing({
    graph: { edges: [edgeA, edgeB, edgeTail, edgeTailReturn] },
    sourceBlock: 26_700_000,
    sourceBlockHash: "0x" + "11".repeat(32),
    generation: 1,
    effectiveMids: {
      source: { number: 26_700_000, hash: "0x" + "11".repeat(32), generation: 1 },
      reference: "default",
      complete: true,
      referenceWethInput: refIn,
      wallMs: 0,
      rows: new Map([
        [
          "edge-weth-usdc",
          {
            edgeId: "edge-weth-usdc",
            status: "quoted",
            amountIn: refIn,
            amountOut: 50n * E6,
            effectiveMid: Number(50n * E6) / Number(refIn),
            instanceKey: POOL_A,
            tokenIn: WETH,
            tokenOut: USDC,
          },
        ],
        [
          "edge-usdc-weth",
          {
            edgeId: "edge-usdc-weth",
            status: "quoted",
            amountIn: 50n * E6,
            amountOut: refIn,
            effectiveMid: Number(refIn) / Number(50n * E6),
            instanceKey: POOL_B,
            tokenIn: USDC,
            tokenOut: WETH,
          },
        ],
        [
          "edge-weth-longtail",
          {
            edgeId: "edge-weth-longtail",
            status: "quoted",
            amountIn: refIn,
            amountOut: 100n * E18,
            effectiveMid: Number(100n * E18) / Number(refIn),
            instanceKey: "0x5555555555555555555555555555555555555555",
            tokenIn: WETH,
            tokenOut: LONG_TAIL_TOK,
          },
        ],
        [
          "edge-longtail-weth",
          {
            edgeId: "edge-longtail-weth",
            status: "quoted",
            amountIn: 100n * E18,
            amountOut: refIn + 10n ** 15n,
            effectiveMid: Number(refIn + 10n ** 15n) / Number(100n * E18),
            instanceKey: "0x6666666666666666666666666666666666666666",
            tokenIn: LONG_TAIL_TOK,
            tokenOut: WETH,
          },
        ],
      ]),
    },
  } as never);

  // Build initial closure once over core hubs (WETH, USDC) — LONG_TAIL_TOK is NOT a hub!
  graph.registerClosureHubTokens([WETH, USDC]);
  await graph.buildFrozenClosureAsync({ allowProtocolRepeats: true, maxBaseHops: 3 });
  assert.equal(buildAsyncCalls, 1);
  assert.equal(buildSyncCalls, 0);

  // Long-tail overlay token MUST still see closure as warm and NOT trigger any rebuild!
  assert.equal(graph.hasReadyClosure([WETH, LONG_TAIL_TOK], true, 4), true);
  await graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "edge-weth-longtail", amountIn: refIn, amountOut: 105n * E18 }],
    { fundingTokens: [WETH], maxHops: 4, useFrozenClosure: true },
  );
  assert.equal(buildAsyncCalls, 1, "long-tail overlay token must NOT trigger full closure rebuild");
  assert.equal(buildSyncCalls, 0);
  assert.equal(enumClosureAsyncCalls, 1);
});

test("Wave A+ P0-D4/D5: run-contract.json releaseSha256/releaseDir, FlightRecorder 0700 sudo fallback, mergedStateDiff, and gap-report sudo streaming", async (t) => {
  const base = makeTempDir(t, "wave-a-plus-d4d5-");
  const runsRoot = join(base, "runs");
  const fakeRelDir = join(base, "release-contract-only");
  mkdirSync(fakeRelDir, { recursive: true });
  const expectedSha = "a".repeat(64);

  // 1. resolveLiveRunSelection reads releaseSha256 & releaseDir from run-contract.json cleanly
  const runDir = createFakeLiveRun(runsRoot, "live-20261225-010000-contract", {
    permitStatus: "stopped",
    windowActivated: true,
    request: { runId: "live-20261225-010000-contract" },
  });
  writeFileSync(
    join(runDir, "run-contract.json"),
    JSON.stringify({
      schemaVersion: 1,
      runId: "live-20261225-010000-contract",
      releaseDir: fakeRelDir,
      releaseSha256: expectedSha.toUpperCase(),
    }) + "\n",
    "utf8",
  );
  const resolved = resolveLiveRunSelection({ spec: runDir, runsRoot });
  assert.equal(resolved.releaseSha256, expectedSha);
  assert.equal(resolved.releaseDir, fakeRelDir);

  // 2. readLiveRunFlightRecorder falls back to sudoReader on unreadable 0700 dir & reads mergedStateDiff
  const MERGED_POOL = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const LEGACY_POOL = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  let sudoFrCalled = 0;
  const frLoaded = readLiveRunFlightRecorder(runDir, {
    isDirReadableDirectly: () => false,
    sudoReader: (dir) => {
      sudoFrCalled++;
      assert.equal(dir, resolve(runDir));
      return {
        dbPath: join(dir, "flight-recorder", "index.sqlite"),
        rows: [
          {
            trace_id: 1,
            timestamp_ns: "1700000000000000000",
            elapsed_us: 1200,
            target_block: 205,
            stage_id: 0,
            stage_name: "S0_INGRESS",
            source_name: "bombora",
            stall_code: 0,
            stall_name: "OK",
            is_terminal: 1,
            victim_key: "bombora:1",
            victim_tx_hash: null,
            stream_name: "bombora",
            stream_seq: 1,
            outcome: "no_cycle",
            gross_wei: null,
            net_wei: null,
            payload_json: JSON.stringify({
              streamName: "bombora",
              seq: 1,
              pricedAddresses: [POOL_A],
              mergedStateDiff: { [MERGED_POOL]: { "0x0": "0x1" } },
              stateDiff: { [LEGACY_POOL]: { "0x0": "0x1" } },
            }),
          },
        ],
      };
    },
  });
  assert.equal(sudoFrCalled, 1);
  assert.equal(frLoaded.available, true);
  assert.equal(frLoaded.sourceMode, "flight-recorder");
  const frPriced205 = frLoaded.stateStreamPricedAddressesByBlock.get(205);
  assert.ok(frPriced205?.has(POOL_A));
  assert.ok(frPriced205?.has(MERGED_POOL), "FlightRecorder must read mergedStateDiff keys");
  assert.equal(frPriced205?.has(LEGACY_POOL), false, "mergedStateDiff takes precedence over legacy stateDiff");

  // 3. loadStateStreamPipelineFactsForRun supports usedSudoReader=true via sudoLineStreamer (never early-returns empty)
  const sudoRunInfo: ResolvedLiveRunInfo = {
    ...resolved,
    usedSudoReader: true,
  };
  const facts = await loadStateStreamPipelineFactsForRun(sudoRunInfo, new Set([205]), {
    sudoLineStreamer: async ({ target, filter, onLine }) => {
      if (target === "events" && filter === "block_scan_result") {
        onLine(JSON.stringify({ type: "block_scan_result", source_block: 204, stages: { enumeration: { status: "not-run" } } }));
        return true;
      }
      if (target === "state-stream-frames" && filter === "frame_lifecycle_facts") {
        onLine(
          JSON.stringify({
            type: "frame_lifecycle",
            targetBlock: 205,
            recordingFacts: {
              r2Quotes: [{ edgeId: "e-sudo-1", source: "probed" }],
              enumTable: [{ edgeId: "e-sudo-1", status: "admitted" }],
            },
          }),
        );
        return true;
      }
      return false;
    },
  });
  assert.equal(facts.available, true, "0700 sudo run must load pipeline facts instead of returning empty");
  assert.equal(facts.blockScanNotRunBlocks.has(205), true);
  assert.equal(facts.globalEdgeStats.get("e-sudo-1")?.r2Probed, 1);
  assert.equal(facts.globalEdgeStats.get("e-sudo-1")?.enumTableAdmitted, 1);

  // 4. loadStateStreamFramesPricedByBlock extracts mergedStateDiff (and legacy stateDiff fallback) on direct + sudo paths
  const directFramesPath = join(runDir, "state-stream-frames.jsonl");
  writeFileSync(
    directFramesPath,
    [
      JSON.stringify({
        type: "frame",
        frame: {
          targetBlock: 205,
          pricedAddresses: [POOL_A],
          mergedStateDiff: { [MERGED_POOL]: { "0x0": "0x1" } },
          stateDiff: { [LEGACY_POOL]: { "0x0": "0x1" } },
        },
      }),
      JSON.stringify({
        type: "frame",
        frame: {
          targetBlock: 206,
          pricedAddresses: [],
          stateDiff: { [LEGACY_POOL]: { "0x0": "0x2" } },
        },
      }),
    ].join("\n") + "\n",
    "utf8",
  );
  const directPriced = await loadStateStreamFramesPricedByBlock(
    { ...resolved, usedSudoReader: false },
    new Set([205, 206]),
  );
  assert.ok(directPriced.get(205)?.has(POOL_A));
  assert.ok(directPriced.get(205)?.has(MERGED_POOL), "must extract mergedStateDiff addresses");
  assert.equal(directPriced.get(205)?.has(LEGACY_POOL), false, "must prefer mergedStateDiff over legacy stateDiff");
  assert.ok(directPriced.get(206)?.has(LEGACY_POOL), "must fallback to legacy stateDiff when mergedStateDiff absent");

  const sudoPriced = await loadStateStreamFramesPricedByBlock(sudoRunInfo, new Set([205]), {
    sudoLineStreamer: async ({ target, filter, onLine }) => {
      assert.equal(target, "state-stream-frames");
      assert.equal(filter, "priced_or_diff");
      onLine(
        JSON.stringify({
          type: "frame",
          frame: {
            targetBlock: 205,
            pricedAddresses: [POOL_B],
            mergedStateDiff: { [MERGED_POOL]: { "0x0": "0x3" } },
          },
        }),
      );
      return true;
    },
  });
  assert.ok(sudoPriced.get(205)?.has(POOL_B));
  assert.ok(sudoPriced.get(205)?.has(MERGED_POOL));

  // 5. bounded-live-launcher.mjs helpers: SEARCHER_AUTHORIZED_RUN_DIR, releaseDir/releaseSha256, live mdbx default, offline exit sqlite
  const launcherUrl = pathToFileURL(resolve(LISTENER_DIR, "../scripts/bounded-live-launcher.mjs")).href;
  const launcher = (await import(launcherUrl)) as {
    resolveLiveHotEngineMode: (cfg?: Record<string, string>, chk?: Record<string, string>) => string | undefined;
    buildRunContractRecord: (arg: Record<string, unknown>) => Record<string, unknown>;
    buildLaunchedSearcherEnv: (arg: Record<string, unknown>) => Record<string, string>;
    materializeFlightRecorderSqliteOnExit: (arg: Record<string, unknown>) => Record<string, unknown>;
  };

  assert.equal(launcher.resolveLiveHotEngineMode({}, { mdbxStateDb: "/mnt/reth/mainnet/db" }), "mdbx");
  assert.equal(launcher.resolveLiveHotEngineMode({}, { mdbxStateDb: "1" }), "mdbx");
  assert.equal(launcher.resolveLiveHotEngineMode({}, { mdbxStateDb: "0" }), undefined);
  assert.equal(
    launcher.resolveLiveHotEngineMode(
      { SEARCHER_HOT_ENGINE_MODE: "mdbx" },
      { hotEngineMode: "phase1-bin", mdbxStateDb: "/mnt/reth/mainnet/db" },
    ),
    "phase1-bin",
  );

  const launchedEnv = launcher.buildLaunchedSearcherEnv({
    run: runDir,
    config: { SEARCHER_AUTHORIZED_RUN_DIR: "/evil/override" },
    check: { endpoint: "http://127.0.0.1:8545", mdbxStateDb: "/mnt/reth/mainnet/db" },
    secret: "0x" + "1".repeat(64),
    credentialEnv: { SEARCHER_AUTHORIZED_RUN_DIR: "/evil/cred" },
    release: { head: "a".repeat(40) },
    isSql: true,
    runReady: null,
  });
  assert.equal(launchedEnv.SEARCHER_AUTHORIZED_RUN_DIR, runDir);
  assert.equal(launchedEnv.SEARCHER_HOT_ENGINE_MODE, "mdbx");

  const contractRec = launcher.buildRunContractRecord({
    isSql: true,
    request: { runId: "live-test", blocks: 10 },
    profile: { wallet: OWNER, executor: EXECUTOR, release: fakeRelDir, releaseSha256: expectedSha },
    release: { sourceBundleSha256: "b".repeat(64), ready24: { rows: 1 }, priceSource: "native-fresh" },
    window: { permit: { mode: "backrun", minimumBalanceWei: "1" } },
    config: {},
    check: { balance: 10n },
    strategy: "backrun",
    resumePrices: "0",
    runReady: null,
    now: 1_700_000_000_000,
  });
  assert.equal(contractRec.releaseDir, fakeRelDir);
  assert.equal(contractRec.releaseSha256, expectedSha);

  // Offline sqlite materializer skips cleanly when flight-recorder dir or segments are absent
  const skipRes = launcher.materializeFlightRecorderSqliteOnExit({ runDir });
  assert.equal(skipRes.status, "skipped");
  assert.equal(skipRes.indexed, false);
});
