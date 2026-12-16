import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  HISTORICAL_LIVE_PRODUCTION_ENTRY,
  assertTargetBlindReplayEnvironment,
  forwardedProductionEnvironment,
  historicalCheckpointEvidence,
  historicalPoolUniverseEvidence,
  runBoundedHistoricalPrepare,
} from "./historical-live-production-replay-contract.js";
import {
  forkBotVmInstallationEnabled,
} from "../../shared/executor/botvm-executor.js";
import {
  prepareBlockScanExecutionWorkerFork,
  startBlockScanBackgroundFork,
  type BlockScanExecutionWorker,
} from "../blockscan-runtime-loop.js";
import type { StartupCheckpointEnvelope } from
  "../universe-rebuild-checkpoint.js";
import {
  BLIND_PRODUCTION_RAW_PROFILE,
  blindProductionControlFailureRecord,
  validateBlindProductionControlFailureRecord,
  type BlindProductionPrepareControl,
} from "../blind-production-audit.js";

const HASH = `0x${"1".repeat(64)}`;
const listenerRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

assert.throws(
  () => assertTargetBlindReplayEnvironment({ AB_EXPECTED_ROUTE: "[]" }),
  /target-specific environment AB_EXPECTED_ROUTE/,
);

const prepareAttempts: number[] = [];
const prepareControl: BlindProductionPrepareControl = {
  type: "prepare",
  profile: BLIND_PRODUCTION_RAW_PROFILE,
  attemptNonce: "ab".repeat(32),
  base: { number: 20, hash: HASH, stateRoot: HASH },
};
const controlFailure = blindProductionControlFailureRecord(
  prepareControl,
  new Error("transient"),
);
assert.equal(
  validateBlindProductionControlFailureRecord(
    controlFailure,
    prepareControl,
  ).attemptNonce,
  prepareControl.attemptNonce,
);
assert.throws(
  () => validateBlindProductionControlFailureRecord(controlFailure, {
    ...prepareControl,
    attemptNonce: "cd".repeat(32),
  }),
  /control failure mismatch/,
);
assert.equal(
  await runBoundedHistoricalPrepare({
    maxAttempts: 3,
    async attempt(attemptNumber) {
      prepareAttempts.push(attemptNumber);
      return attemptNumber === 1
        ? { status: "failed", message: "transient" }
        : { status: "ready", value: "ready" };
    },
  }),
  "ready",
);
assert.deepEqual(prepareAttempts, [1, 2]);
await assert.rejects(
  runBoundedHistoricalPrepare({
    maxAttempts: 2,
    async attempt() {
      return { status: "failed", message: "still unavailable" };
    },
  }),
  /failed after 2 attempts: still unavailable/,
);
assert.throws(
  () => assertTargetBlindReplayEnvironment({ SEARCHER_TARGET_POOL: "0x1" }),
  /target-specific environment SEARCHER_TARGET_POOL/,
);
assert.doesNotThrow(() => assertTargetBlindReplayEnvironment({
  npm_config_target_arch: "arm64",
  SYSTEM_TARGET: "host-only",
}));
const forwarded = forwardedProductionEnvironment({
  PATH: process.env.PATH,
  NODE_OPTIONS: "--require=/tmp/inject.js",
  BLIND_PREFIX_THROUGH_INDEX: "105",
  SEARCHER_BLOCKSCAN_MAX_CANDIDATES: "100",
  SEARCHER_BLOCKSCAN_MIN_SPREAD_BPS: "10",
  SEARCHER_BLIND_PREPARE_BUDGET_MS: "999999",
  SEARCHER_BLIND_BASE_PRICING_CACHE_PATH: "/tmp/cache.jsonl",
  SEARCHER_BLIND_USE_INCUMBENT_READY: "1",
  SEARCHER_FORCE_INCLUDE_POOLIDS_PATH: "/future.json",
});
assert.equal(forwarded.SEARCHER_BLOCKSCAN_MAX_CANDIDATES, "100");
assert.equal(forwarded.SEARCHER_BLOCKSCAN_MIN_SPREAD_BPS, "10");
assert.equal(forwarded.SEARCHER_BLIND_PREPARE_BUDGET_MS, undefined);
assert.equal(forwarded.SEARCHER_BLIND_BASE_PRICING_CACHE_PATH, undefined);
assert.equal(forwarded.SEARCHER_BLIND_USE_INCUMBENT_READY, undefined);
assert.equal(forwarded.SEARCHER_FORCE_INCLUDE_POOLIDS_PATH, undefined);
assert.equal(forwarded.BLIND_PREFIX_THROUGH_INDEX, undefined);
assert.equal(forwarded.NODE_OPTIONS, undefined);

assert.equal(forkBotVmInstallationEnabled(false, undefined), false);
assert.equal(forkBotVmInstallationEnabled(true, undefined), false);
assert.equal(forkBotVmInstallationEnabled(true, "1"), true);
assert.throws(
  () => forkBotVmInstallationEnabled(false, "1"),
  /replay-only/,
);

const forkOrder: string[] = [];
const worker = {
  state: {
    provider: {},
    async forkAt() {
      forkOrder.push("fork");
    },
    stop() {
      forkOrder.push("stop");
    },
  },
  solver: {},
  simulator: {},
  async prepareFork() {
    forkOrder.push("prepare");
  },
} as unknown as BlockScanExecutionWorker;
await prepareBlockScanExecutionWorkerFork({
  worker,
  sourceBlock: 20,
  sourceBlockHash: HASH,
  deadlineAtMs: Date.now() + 10_000,
  signal: new AbortController().signal,
  async readBlockHash() {
    forkOrder.push("hash");
    return HASH;
  },
});
assert.deepEqual(forkOrder, ["fork", "hash", "prepare"]);
forkOrder.length = 0;
await assert.rejects(prepareBlockScanExecutionWorkerFork({
  worker,
  sourceBlock: 20,
  sourceBlockHash: HASH,
  deadlineAtMs: Date.now() + 10_000,
  signal: new AbortController().signal,
  async readBlockHash() { return `0x${"2".repeat(64)}`; },
}), /worker fork hash mismatch/);
assert.deepEqual(forkOrder, ["fork"], "install must not run on a wrong fork");

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
const foreground = new AbortController();
const forkReady = deferred();
let starts = 0;
let stops = 0;
const background = startBlockScanBackgroundFork({
  signal: foreground.signal,
  async prepare() { starts++; await forkReady.promise; },
  async stopAndWait() { stops++; },
});
await Promise.resolve();
assert.equal(starts, 1);
let simReady = false;
const wait = background.wait(foreground.signal, Date.now() + 10_000)
  .then(() => { simReady = true; });
await Promise.resolve();
assert.equal(simReady, false, "foreground progresses while fork/final sim wait");
forkReady.resolve();
await wait;
await background.wait(foreground.signal, Date.now() + 10_000);
assert.equal(starts, 1, "one preparation reused by all final sim intents");
await background.close(new Error("pass complete"));
await background.close(new Error("idempotent cleanup"));
assert.equal(stops, 0, "healthy completed fork retained for anvil_reset");
await assert.rejects(background.wait(foreground.signal, Date.now() + 10_000));

for (const mode of ["new-head", "terminate"] as const) {
  const pass = new AbortController();
  let reaped = 0;
  const job = startBlockScanBackgroundFork({
    signal: pass.signal,
    async prepare() {},
    async stopAndWait() { reaped++; },
  });
  await job.wait(pass.signal, Date.now() + 10_000);
  pass.abort(new Error("new head after preparation completed"));
  if (mode === "terminate") job.cancel(new Error("interrupted simulation"));
  await assert.rejects(job.wait(pass.signal, Date.now() + 10_000));
  await job.close(new Error("pass ended"));
  await job.close(new Error("idempotent cleanup"));
  assert.equal(reaped, mode === "terminate" ? 1 : 0,
    "a cancelled pass retains an idle prepared fork, but never a retired simulation worker");
}

// A non-cooperative preparation may resolve after abort, before close begins.
// Its late fulfillment must not turn an interrupted reset into a reusable fork.
{
  const pass = new AbortController();
  const release = deferred();
  let reaped = false;
  const job = startBlockScanBackgroundFork({
    signal: pass.signal,
    async prepare() { await release.promise; },
    async stopAndWait() { reaped = true; },
  });
  await Promise.resolve();
  pass.abort(new Error("new head during preparation"));
  release.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await job.close(new Error("pass ended after late preparation"));
  assert.equal(reaped, true, "late completion after cancellation still requires reaping");
}

const failed = startBlockScanBackgroundFork({
  signal: foreground.signal,
  async prepare() { throw new Error("fork failed in background"); },
  async stopAndWait() { stops++; },
});
// Leave a full turn before waiting: early rejection must already be handled.
await new Promise<void>((resolve) => setImmediate(resolve));
await assert.rejects(
  failed.wait(foreground.signal, Date.now() + 10_000),
  /fork failed in background/,
);
await failed.close(new Error("failed pass"));
assert.equal(stops, 1);

for (const mode of ["new-head", "deadline", "early-exit", "terminate"] as const) {
  const pass = new AbortController();
  const prepareSettled = deferred();
  let preparationSignal!: AbortSignal;
  let reaped = false;
  let executed = false;
  const job = startBlockScanBackgroundFork({
    signal: pass.signal,
    async prepare(signal) {
      preparationSignal = signal;
      await prepareSettled.promise;
    },
    async stopAndWait() { reaped = true; },
  });
  await Promise.resolve();
  let finalWait: Promise<void> | undefined;
  if (mode !== "early-exit") {
    finalWait = job.wait(pass.signal, Date.now() + (mode === "deadline" ? 10 : 10_000))
      .then(() => { executed = true; });
    const rejected = assert.rejects(finalWait);
    if (mode === "new-head") pass.abort(new Error("new head"));
    if (mode === "terminate") {
      job.cancel(new Error("retired final sim worker"));
      prepareSettled.resolve();
    }
    await rejected;
  }
  const closing = job.close(new Error("pass exited"));
  assert.equal(preparationSignal.aborted, true);
  if (mode !== "terminate") {
    await Promise.resolve();
    assert.equal(reaped, false, "cleanup drains pending work before worker reuse");
  }
  prepareSettled.resolve();
  await closing;
  assert.equal(reaped, true);
  assert.equal(executed, false, "no late simulation after cancellation/deadline/exit");
}

const runtimeLoopSource = readFileSync(
  resolve(listenerRoot, "src/searcher/blockscan-runtime-loop.ts"), "utf8",
);
assert.doesNotMatch(runtimeLoopSource, /prepareExecution[,\s:]/);
assert.match(runtimeLoopSource,
  /if \(!startupWarmAttempt && !this\.priceCatchupPending && !reorgCatchupAttempt\) \{\s*for \(const worker of blockScanFinalSimulationWorkers\)/);
assert.match(runtimeLoopSource,
  /await preparation\.wait\(input\.signal, input\.schedule\.deadlineAtMs\)/);
assert.match(runtimeLoopSource,
  /assertFinalSimulationSource\(input\.generation, input\.source\);[\s\S]*?input\.signal\.aborted[\s\S]*?Date\.now\(\) >= input\.schedule\.deadlineAtMs[\s\S]*?return blockScanWorkerRunner\.simulate\(\{ \.\.\.input, resource: input\.resource \}\)/);

const checkpoint = checkpointFixture(20);
const evidence = historicalCheckpointEvidence(checkpoint, 20);
assert.equal(evidence.readyCutoff, 20);
assert.equal(evidence.verifiedMemos, 1);
assert.throws(
  () => historicalCheckpointEvidence(checkpointFixture(21), 20),
  /look-ahead ready\.cutoff=21 base=20/,
);
const futureMemo = checkpointFixture(20);
(futureMemo.verifiedMemos.candidate as {
  validity: { proofSource: { number: number; hash: string } };
}).validity.proofSource.number = 21;
assert.throws(
  () => historicalCheckpointEvidence(futureMemo, 20),
  /look-ahead verifiedMemo/,
);
assert.throws(
  () => historicalCheckpointEvidence({
    ...checkpoint,
    inProgressRun: {} as StartupCheckpointEnvelope["inProgressRun"],
  }, 20),
  /in-progress run/,
);

const work = mkdtempSync(join(tmpdir(), "historical-live-contract-"));
try {
  const universePath = join(work, "universe.json");
  const universe = JSON.stringify({
    schemaVersion: 2,
    fromBlock: 10,
    toBlock: 20,
    registry: { sourceFingerprints: [] },
    pools: [],
  });
  writeFileSync(universePath, universe);
  const contentSha256 = createHash("sha256").update(universe).digest("hex");
  writeFileSync(`${universePath}.manifest.json`, JSON.stringify({
    schemaVersion: 1,
    profile: "pool-universe-build-manifest-v1",
    chainId: 1,
    source: { number: 20, hash: HASH, stateRoot: HASH },
    inputs: { fromBlock: 10, toBlock: 20 },
    output: { contentSha256, pools: 0 },
    registry: { sourceFingerprints: [] },
  }));
  assert.equal(historicalPoolUniverseEvidence(universePath, 20).toBlock, 20);
  assert.throws(
    () => historicalPoolUniverseEvidence(universePath, 19),
    /toBlock <= base/,
  );
} finally {
  rmSync(work, { recursive: true, force: true });
}

const replaySource = readFileSync(
  resolve(listenerRoot, "src/searcher/test/historical-live-production-replay.mjs"),
  "utf8",
);
assert.match(replaySource, /HISTORICAL_LIVE_PRODUCTION_ENTRY/);
assert.match(
  replaySource,
  /BLIND_PRODUCTION_READY_PREFIX,\s*blindProductionAuditHash,/,
);
assert.match(
  replaySource,
  /SEARCHER_BLIND_USE_INCUMBENT_READY:\s*"1"/,
);
assert.match(
  replaySource,
  /SEARCHER_BLIND_PREPARE_BUDGET_MS:\s*String\(prepareBudgetMs\)/,
);
assert.match(
  replaySource,
  /SEARCHER_BLIND_BASE_PRICING_RPC_URL:\s*controllerUpstreamRpc/,
);
assert.match(
  replaySource,
  /SEARCHER_BLIND_BASE_PRICING_CACHE_PATH/,
);
assert.doesNotMatch(replaySource, /SEARCHER_BLOCKSCAN_MAX_HOPS:\s*"6"/);
const negativeBase = spawnSync(
  process.execPath,
  [resolve(
    listenerRoot,
    "src/searcher/test/historical-live-production-replay.mjs",
  )],
  {
    cwd: listenerRoot,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      PATH: process.env.PATH,
      BLIND_BASE_NUMBER: "-1",
      BLIND_SOURCE_NUMBER: "0",
      BLIND_RUN_DIR: resolve(tmpdir(), "historical-live-negative-base"),
      BLIND_PRODUCTION_COMMIT: "0".repeat(40),
    },
  },
);
assert.equal(negativeBase.status, 1);
assert.match(
  `${negativeBase.stdout}\n${negativeBase.stderr}`,
  /invalid historical live production replay environment/,
);
const invoked = spawnSync(
  process.execPath,
  ["--import", "tsx", HISTORICAL_LIVE_PRODUCTION_ENTRY],
  {
    cwd: listenerRoot,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      PATH: process.env.PATH,
      SEARCHER_TEST_DISABLE_DOTENV: "1",
      SEARCHER_LIVE_RPC_URL: "http://127.0.0.1:1",
      SEARCHER_DRY_RUN: "1",
      BOTVM_ADDRESS: "0x" + "ab".repeat(20),
    },
  },
);
assert.equal(invoked.status, 1);
assert.match(
  `${invoked.stdout}\n${invoked.stderr}`,
  /keyless dry-run requires BOTVM_OWNER/,
  "the replay entry must remain the real production main",
);
assert.match(replaySource, /\.\.\.PRODUCTION_EXECUTION_SETTINGS,/);
assert.doesNotMatch(replaySource, /childEnv\.(OWNER_)?PRIVATE_KEY\s*=/);
// Incumbent Ready was retired. Verify the active replay-only pricing source guard.
const pricingOutsideReplay = spawnSync(
  process.execPath,
  ["--import", "tsx", HISTORICAL_LIVE_PRODUCTION_ENTRY],
  {
    cwd: listenerRoot,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      PATH: process.env.PATH,
      SEARCHER_TEST_DISABLE_DOTENV: "1",
      SEARCHER_DRY_RUN: "1",
      SEARCHER_LIVE_RPC_URL: "http://127.0.0.1:1",
      SEARCHER_BLIND_BASE_PRICING_RPC_URL: "http://127.0.0.1:1",
      BOTVM_ADDRESS: "0x" + "ab".repeat(20),
      BOTVM_OWNER: "0x" + "cd".repeat(20),
    },
  },
);
assert.equal(pricingOutsideReplay.status, 1);
assert.match(
  `${pricingOutsideReplay.stdout}\n${pricingOutsideReplay.stderr}`,
  /SEARCHER_BLIND_BASE_PRICING_RPC_URL is replay-only/,
);

console.log("historical-live-production-replay-contract PASS");

function checkpointFixture(cutoffNumber: number): StartupCheckpointEnvelope {
  const source = Object.freeze({
    number: cutoffNumber,
    hash: HASH,
    generation: 1,
  });
  return {
    revision: 1,
    verifiedMemos: {
      candidate: {
        familyCandidateKey: "candidate",
        familyInstanceKey: "instance",
        familyId: "family",
        candidateKey: "candidate",
        instanceKey: "instance",
        candidateFingerprint: "a".repeat(64),
        familyDefinitionHash: "b".repeat(64),
        validity: {
          policy: "immutable-code",
          authorityFingerprint: "c".repeat(64),
          proofSource: { number: cutoffNumber, hash: HASH },
        },
        verifiedIdentity: {},
        compiledDescriptor: {},
        staticProjection: {},
        evidenceFingerprint: "d".repeat(64),
        candidateSnapshot: {},
        memoFingerprint: "e".repeat(64),
      },
    },
    inProgressRun: null,
    retryableAttemptsByCandidateKey: {},
    readyGeneration: {
      generation: 1,
      cutoff: source,
      universeRange: { fromBlock: Math.max(0, cutoffNumber - 10), toBlock: cutoffNumber },
      universeHash: "a".repeat(64),
      catalogHash: "b".repeat(64),
      activeInstanceKeys: ["instance"],
      publicationSetHash: "c".repeat(64),
      candidateAccounting: {
        total: 1,
        verified: 1,
        terminalRejected: 0,
        retryable: 0,
        remainingUnaccounted: 0,
      },
      observedThrough: { number: cutoffNumber, hash: HASH },
      appliedThrough: { number: cutoffNumber, hash: HASH },
      sourceCoverage: [],
      graphSnapshot: {},
      graphHash: "d".repeat(64),
      catalogSnapshot: {},
    },
    checkpointFingerprint: "f".repeat(64),
  };
}
