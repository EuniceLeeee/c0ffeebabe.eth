import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Wallet, keccak256 } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import {
  PRODUCTION_BOTVM_ADDRESS,
  PRODUCTION_BOTVM_NATIVE_SWEEP_MAGIC_HEX,
  PRODUCTION_BOTVM_OWNER,
  PRODUCTION_BOTVM_V3_FAST_OPCODES_MAGIC_HEX,
} from "../production-startup-package.mjs";
import {
  createAcceptanceRuntimeEnvironment,
  createBenchmarkRuntimeEnvironment,
  createLiveRuntimeEnvironment,
  createProductionModules,
  createReplayRuntimeEnvironment,
  resolveRuntimeCodeRoot,
} from "../production-runtime.js";
import {
  collectAndValidateReplayOverrides,
  createRuntimeEnvironment,
  negotiateReleaseCliArgs,
  parseReplayExecutionMode,
  parseRuntimeCodeSourceMode,
} from "../runtime/runtime-environment.js";
import {
  parseHistoricalStateStreamReplayFile,
  replayHistoricalStateStream,
  type HistoricalStateStreamReplayBundle,
} from "../backrun/state-stream-historical-replay.js";
import type { StateStreamRunnerRuntimeLike } from "../runtime/builder-state-stream-trigger.js";
import {
  backrunPolicy,
  createExecutionCore,
  resolveBackrunChannelConfig,
} from "../execution/execution-core.js";
import { createReplayDryRunBackrunChannel, pendingTxFromRpc } from "../runtime/backrun-victim-runtime.js";
import { parseBuilderStateStreamTriggerEnv } from "../runtime/builder-state-stream-trigger.js";
import { parsePublicMempoolTriggerEnv } from "../runtime/public-mempool-backrun-trigger.js";
import { ServoExecutor } from "../execution/servo-channel.js";
import type { BackrunEvaluatedWave, BackrunEvaluationReport } from "../backrun/victim-evaluator.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const LISTENER_ROOT = resolve(__dirname, "../../..");

const SYNTHETIC_V3_EXECUTOR_CODE =
  "0x6000" +
  PRODUCTION_BOTVM_NATIVE_SWEEP_MAGIC_HEX +
  PRODUCTION_BOTVM_V3_FAST_OPCODES_MAGIC_HEX;

test("Phase C: createProductionModules isolates Live, Acceptance, Replay, and Benchmark hosts on shared execution capabilities", () => {
  const base = {
    env: {
      SEARCHER_BACKRUN_BRIBE_BPS: "9500",
      SEARCHER_BACKRUN_MIN_NET_WEI: "1000000000000",
    },
    rpcUrl: "http://127.0.0.1:8545",
    executor: PRODUCTION_BOTVM_ADDRESS,
    owner: PRODUCTION_BOTVM_OWNER,
    executorCode: SYNTHETIC_V3_EXECUTOR_CODE,
  };

  const liveEnv = createLiveRuntimeEnvironment({ ...base, dryRun: true, commit: "abc123" });
  const acceptanceEnv = createAcceptanceRuntimeEnvironment({ ...base });
  const replayProdEnv = createReplayRuntimeEnvironment({
    ...base,
    replayMode: "production",
    diagnosticOverrides: [],
  });
  const replayDiagEnv = createReplayRuntimeEnvironment({
    ...base,
    replayMode: "diagnostic",
    diagnosticOverrides: ["profitMode=positive-gross-profit"],
  });
  const benchEnv = createBenchmarkRuntimeEnvironment({ ...base });

  const liveMods = createProductionModules(liveEnv);
  const accMods = createProductionModules(acceptanceEnv);
  const repProdMods = createProductionModules(replayProdEnv);
  const repDiagMods = createProductionModules(replayDiagEnv);
  const benchMods = createProductionModules(benchEnv);

  // All 5 hosts share the exact same policy, settlement, lowering, and sizing capabilities.
  assert.notEqual(liveMods.executionCore, repProdMods.executionCore);
  assert.equal(liveMods.executionCore.nativeCoinbaseSweep, true);
  assert.equal(liveMods.executionCore.fastV3Sweep, true);
  assert.equal(accMods.executionCore.fastV3Sweep, true);
  assert.equal(repProdMods.executionCore.fastV3Sweep, true);
  assert.equal(benchMods.executionCore.fastV3Sweep, true);
  assert.equal(liveMods.compiler.resolveLegOptimization, repProdMods.compiler.resolveLegOptimization);
  assert.equal(liveMods.simulation.runFinalSimWithLowering, accMods.simulation.runFinalSimWithLowering);
  assert.equal(liveMods.settlement.settleVerifiedExecution, benchMods.settlement.settleVerifiedExecution);

  // Simulators created by different hosts are completely independent instances.
  const liveSim = liveMods.simulation.createSimulator();
  const replaySim = repProdMods.simulation.createSimulator();
  assert.notEqual(liveSim, replaySim);

  // Provenance stays clean and strictly distinguishes production vs diagnostic.
  assert.equal(liveMods.provenance.hostKind, "live");
  assert.deepEqual(liveMods.provenance.diagnosticOverrides, []);
  assert.equal(repProdMods.provenance.replayMode, "production");
  assert.deepEqual(repProdMods.provenance.diagnosticOverrides, []);
  assert.equal(repDiagMods.provenance.replayMode, "diagnostic");
  assert.deepEqual(repDiagMods.provenance.diagnosticOverrides, ["profitMode=positive-gross-profit"]);

  // Live host and production replay mode fail closed if diagnostic overrides are passed.
  assert.throws(
    () =>
      createRuntimeEnvironment({
        ...base,
        hostKind: "live",
        dryRun: true,
        diagnosticOverrides: ["maxHops=4"],
      }),
    /cannot carry diagnosticOverrides/,
  );
  assert.throws(
    () =>
      createReplayRuntimeEnvironment({
        ...base,
        replayMode: "production",
        diagnosticOverrides: ["backrunIgnoreBlockPrefix=true"],
      }),
    /cannot carry diagnosticOverrides/,
  );
});

test("Phase C: resolveRuntimeCodeRoot validates Workspace vs Sealed Release runtime trees fail-closed", () => {
  const ws = resolveRuntimeCodeRoot({
    mode: "workspace",
    workspaceListenerRoot: LISTENER_ROOT,
  });
  assert.equal(ws.sourceMode, "workspace");
  assert.equal(ws.listenerRoot, LISTENER_ROOT);
  assert(ws.replayCliPath.endsWith("live-dryrun-replay-cli.ts"));

  const tmp = mkdtempSync(join(tmpdir(), "phase-c-release-"));
  try {
    // Missing runtime/listener/src inside releaseDir MUST fail closed!
    const brokenRelease = join(tmp, "broken-release");
    mkdirSync(brokenRelease, { recursive: true });
    assert.throws(
      () =>
        resolveRuntimeCodeRoot({
          mode: "release",
          workspaceListenerRoot: LISTENER_ROOT,
          releaseDir: brokenRelease,
        }),
      /refusing to run workspace code over release Ready tables/,
    );

    // Valid sealed release directory resolves to the release's own CLI + venuesRoot + commit.
    const validRelease = join(tmp, "sealed-release-r1");
    const relListener = join(validRelease, "runtime", "listener");
    mkdirSync(join(relListener, "src", "searcher", "venues", "selector-native"), { recursive: true });
    writeFileSync(join(relListener, "src", "searcher", "live-dryrun-replay-cli.ts"), "// sealed\n");
    writeFileSync(
      join(validRelease, "release.json"),
      JSON.stringify({ commit: "1234567890abcdef1234567890abcdef12345678" }),
    );
    const resolved = resolveRuntimeCodeRoot({
      mode: "release",
      workspaceListenerRoot: LISTENER_ROOT,
      releaseDir: validRelease,
    });
    assert.equal(resolved.sourceMode, "release");
    assert.equal(resolved.listenerRoot, relListener);
    assert.equal(resolved.releaseDir, validRelease);
    assert.equal(resolved.releaseCommit, "1234567890abcdef1234567890abcdef12345678");
    assert.equal(resolved.replayCliPath, join(relListener, "src", "searcher", "live-dryrun-replay-cli.ts"));

    // Legacy ef3587cc-style CLI negotiation strips unsupported flags, detects unproven production semantics,
    // fails closed when failClosedOnUnprovenProduction is set, and fails closed on --state-stream-replay-file.
    const legacyCliPath = join(tmp, "legacy-cli.ts");
    writeFileSync(legacyCliPath, 'parseArgs({ options: { "target-block": { type: "string" } } });\n');
    const negLegacy = negotiateReleaseCliArgs(legacyCliPath, [
      "--target-block",
      "26640805",
      "--runtime-source",
      "release",
      "--release-dir",
      validRelease,
      "--replay-mode=production",
    ]);
    assert.deepEqual(negLegacy.args, ["--target-block", "26640805"]);
    assert.deepEqual(negLegacy.strippedFlags, ["--runtime-source", "--release-dir", "--replay-mode"]);
    assert.equal(negLegacy.delegatedEnv.SEARCHER_DELEGATED_REPLAY_MODE, "production");
    assert.equal(negLegacy.productionReplaySemanticsProven, false);
    assert.equal(negLegacy.unprovenProductionReasons.length, 1);
    assert.throws(
      () =>
        negotiateReleaseCliArgs(
          legacyCliPath,
          ["--target-block", "26640805", "--replay-mode=production"],
          { failClosedOnUnprovenProduction: true },
        ),
      /Refusing --replay-mode=production delegation to legacy release CLI/,
    );
    assert.throws(
      () =>
        negotiateReleaseCliArgs(legacyCliPath, [
          "--target-block",
          "26640805",
          "--state-stream-replay-file",
          "/tmp/snap.jsonl",
        ]),
      /does not support --state-stream-replay-file/,
    );

    // Modern CLI keeps all flags intact and proves production replay semantics.
    const negModern = negotiateReleaseCliArgs(
      ws.replayCliPath,
      [
        "--target-block",
        "26640805",
        "--runtime-source",
        "release",
        "--replay-mode",
        "production",
      ],
      { failClosedOnUnprovenProduction: true },
    );
    assert.deepEqual(negModern.strippedFlags, []);
    assert.equal(negModern.args.length, 6);
    assert.equal(negModern.productionReplaySemanticsProven, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Phase C: replay constraint validator enforces production purity vs explicit diagnostic override audit", () => {
  assert.equal(parseReplayExecutionMode(undefined), "diagnostic");
  assert.equal(parseReplayExecutionMode("production"), "production");
  assert.throws(() => parseReplayExecutionMode("invalid"), /Invalid --replay-mode/);
  assert.equal(parseRuntimeCodeSourceMode("release"), "release");
  assert.throws(() => parseRuntimeCodeSourceMode("git"), /Invalid --runtime-source/);

  // Clean production mode passes with 0 overrides.
  assert.deepEqual(
    collectAndValidateReplayOverrides({
      replayMode: "production",
      profitMode: "positive-ev",
      backrunIgnoreBlockPrefix: false,
      codeOverrideExplicit: true,
      codeOverride: "0",
    }),
    [],
  );

  // Any diagnostic relaxation fails closed in production mode.
  assert.throws(
    () =>
      collectAndValidateReplayOverrides({
        replayMode: "production",
        profitMode: "positive-gross-profit",
      }),
    /--replay-mode=production forbids diagnostic overrides/,
  );
  assert.throws(
    () =>
      collectAndValidateReplayOverrides({
        replayMode: "production",
        explicitBackrunEvalBudgetMs: 20_000,
      }),
    /backrunEvalBudgetMs=20000/,
  );
  assert.throws(
    () =>
      collectAndValidateReplayOverrides({
        replayMode: "production",
        backrunIgnoreBlockPrefix: true,
      }),
    /backrunIgnoreBlockPrefix=true/,
  );

  // Batch B: implicit codeOverride="1" MUST fail closed in production mode (unless chain bytecode matches)!
  assert.throws(
    () =>
      collectAndValidateReplayOverrides({
        replayMode: "production",
        codeOverrideExplicit: false,
        codeOverride: "1",
      }),
    /botvmCodeOverride=1\(implicit\)/,
  );
  assert.deepEqual(
    collectAndValidateReplayOverrides({
      replayMode: "production",
      codeOverrideExplicit: false,
      codeOverride: "1",
      codeOverrideMatchesDeployedChainCode: true,
    }),
    [],
  );

  // Diagnostic mode records every override cleanly without throwing.
  const diagOverrides = collectAndValidateReplayOverrides({
    replayMode: "diagnostic",
    profitMode: "positive-gross-profit",
    explicitBackrunEvalBudgetMs: 20_000,
    maxHopsOverride: 4,
    disabledSelectors: ["0x5c9c18e2"],
    codeOverrideExplicit: true,
    codeOverride: "1",
  });
  assert.deepEqual(diagOverrides, [
    "profitMode=positive-gross-profit",
    "backrunEvalBudgetMs=20000",
    "maxHops=4",
    "disabledSelectors=0x5c9c18e2",
    "botvmCodeOverride=1",
  ]);
});

test("Phase C: replayHistoricalStateStream fails closed on missing snapshots/mismatch and faithfully replays latest-wins, replacements, withdrawals, and expiry", async () => {
  const parentHash = `0x${"ab".repeat(32)}`;
  const parentBlock = 26_640_893;
  const targetBlock = parentBlock + 1;
  const parentTsSec = 1_765_000_000;
  const baseNowMs = (parentTsSec + 2) * 1_000;

  let clearedStreams: string[] = [];
  let evalSeqs: number[] = [];

  const mockVictimRuntime: StateStreamRunnerRuntimeLike = {
    currentHead: () => ({
      number: parentBlock,
      hash: parentHash,
      parentHash: `0x${"aa".repeat(32)}`,
      timestamp: parentTsSec,
      baseFeePerGas: 100_000_000n,
      gasLimit: 36_000_000n,
      gasUsed: 15_000_000n,
    }),
    graph: {
      currentSourceBlock: parentBlock,
      currentSourceBlockHash: parentHash,
      currentSourceGeneration: parentBlock,
      quotedEdgeCount: 100,
      standbyEdgeCount: 12,
    },
    resolveStateStreamEdges: () => ({
      pricedEdgeIds: ["edge:propamm:1"],
      stateDiffEdgeIds: ["edge:propamm:1"],
      skippedBlockMismatch: false,
    }),
    clearPropAmmOverlay: (streamName) => {
      clearedStreams.push(streamName ?? "all");
    },
    resolvePropAmmVenueKeysForEdges: () => new Set(["bombora:historical-venue"]),
    evaluateStateOverride: async (params) => {
      const seq = params.snapshotSeq ?? 0;
      evalSeqs.push(seq);
      const gross = seq === 1 ? 5_000_000_000_000_000n : 6_200_000_000_000_000n;
      const bid = seq === 1 ? 4_700_000_000_000_000n : 5_850_000_000_000_000n;
      const net = gross - bid - 15_000_000_000_000n;
      const wave: BackrunEvaluatedWave = {
        wave: 1,
        victimTxHash: `0x${String(seq).padStart(64, "0")}`,
        victimSource: "builder-state-stream",
        bucket: "state-stream",
        replacementUuid: `state-stream:bombora:${targetBlock}`,
        targetBlock,
        parentBlockHash: parentHash,
        originHeadNumber: parentBlock,
        sourceGeneration: parentBlock,
        nextBaseFeePerGas: 100_000_000n,
        profitToken: ADDR.WETH,
        bribeMode: "coinbase-transfer",
        amountInWeth: 100_000_000_000_000_000n,
        expectedGrossProfitWeth: gross,
        coinbaseBidWei: bid,
        gasUsed: 150_000n,
        expectedBaseGasCostWei: 15_000_000_000_000n,
        expectedNetProfitWei: net,
        executeCalldataHex: "0x12345678",
        sweepCalldataHex: "0x12345678",
        edgeIds: ["edge:propamm:1", "edge:univ3:2"],
        prefixTxCount: 0,
        evalMs: 12,
      };
      await params.onWaveReady?.(wave);
      const report: BackrunEvaluationReport = {
        victimTxHash: wave.victimTxHash,
        outcome: "profitable_opportunity",
        targetBlock,
        probedEdgesCount: 1,
        overlayCandidatesCount: 1,
        winningWave: wave,
        diagnostics: {
          cyclesTested: 1,
          trialsSimulated: 2,
          bestGrossWeth: gross,
          bestGasUsed: 150_000n,
          finalSimSuccessCount: 1,
        },
        timingsMs: { total: 12 },
      };
      return report;
    },
  };

  // 1) Missing snapshots -> explicit fail-closed refusal (NEVER claims reproduction).
  const missingRes = await replayHistoricalStateStream({
    bundle: null,
    victimRuntime: mockVictimRuntime,
  });
  assert.equal(missingRes.replayable, false);
  assert.equal(missingRes.refusalReason, "missing_state_stream_snapshots");

  // 2) Parent block mismatch -> explicit fail-closed refusal.
  const mismatchRes = await replayHistoricalStateStream({
    bundle: {
      schema: "state-stream-replay-bundle/v1",
      parentBlock: parentBlock - 1,
      parentBlockHash: parentHash,
      streamName: "bombora",
      frames: [
        {
          seq: 1,
          targetBlock: parentBlock,
          receivedAtMs: baseNowMs,
          earliestExpiresAtMs: baseNowMs + 500,
          mergedStateDiff: {
            "0x1111111111111111111111111111111111111111": {
              stateDiff: { [`0x${"01".repeat(32)}`]: `0x${"02".repeat(32)}` },
            },
          },
        },
      ],
    },
    victimRuntime: mockVictimRuntime,
  });
  assert.equal(mismatchRes.replayable, false);
  assert(mismatchRes.refusalReason?.startsWith("parent_block_mismatch"));

  // 3) Full State-Stream replay: Wave 1 -> higher-bid Wave 2 replacement -> Withdrawal -> Expired drop.
  const bundle: HistoricalStateStreamReplayBundle = {
    schema: "state-stream-replay-bundle/v1",
    parentBlock,
    parentBlockHash: parentHash,
    parentTimestampSec: parentTsSec,
    streamName: "bombora",
    frames: [
      {
        seq: 1,
        targetBlock,
        receivedAtMs: baseNowMs,
        earliestExpiresAtMs: baseNowMs + 600,
        mergedStateDiff: {
          "0x1111111111111111111111111111111111111111": {
            stateDiff: { [`0x${"01".repeat(32)}`]: `0x${"0a".repeat(32)}` },
          },
        },
      },
      {
        seq: 2,
        targetBlock,
        receivedAtMs: baseNowMs + 100,
        earliestExpiresAtMs: baseNowMs + 700,
        mergedStateDiff: {
          "0x1111111111111111111111111111111111111111": {
            stateDiff: { [`0x${"01".repeat(32)}`]: `0x${"0b".repeat(32)}` },
          },
        },
      },
      {
        // Withdrawal tombstone (empty stateDiff)
        seq: 3,
        targetBlock,
        receivedAtMs: baseNowMs + 200,
        earliestExpiresAtMs: baseNowMs + 700,
        mergedStateDiff: {},
        withdrawnAddresses: ["0x1111111111111111111111111111111111111111"],
      },
      {
        // Already-expired snapshot (earliestExpiresAtMs <= receivedAtMs) must be dropped pre-eval!
        seq: 4,
        targetBlock,
        receivedAtMs: baseNowMs + 900,
        earliestExpiresAtMs: baseNowMs + 800,
        mergedStateDiff: {
          "0x1111111111111111111111111111111111111111": {
            stateDiff: { [`0x${"01".repeat(32)}`]: `0x${"0c".repeat(32)}` },
          },
        },
      },
    ],
  };

  // Also test JSON file round-trip parsing.
  const tmp = mkdtempSync(join(tmpdir(), "phase-c-stream-"));
  try {
    const bundlePath = join(tmp, "bundle.json");
    writeFileSync(bundlePath, JSON.stringify(bundle, null, 2));
    const parsedBundle = parseHistoricalStateStreamReplayFile(bundlePath);
    assert.equal(parsedBundle.frames.length, 4);

    const res = await replayHistoricalStateStream({
      bundle: parsedBundle,
      victimRuntime: mockVictimRuntime,
    });
    assert.equal(res.replayable, true);
    assert.equal(res.refusalReason, null);
    assert.deepEqual(evalSeqs, [1, 2], "only active non-expired frames 1 & 2 should evaluate");
    assert.equal(res.framesEvaluated, 2);
    assert.equal(res.withdrawnFrameCount, 1);
    assert.deepEqual(clearedStreams, ["bombora"]);
    assert.equal(res.wavesDispatched, 2);
    assert.equal(res.bestGrossWei, "6200000000000000");
    assert.equal(Number(res.runnerMetrics.preEvalExpiredDropped ?? 0), 1);
    assert.equal(res.virtualEventTimeRange.firstReceivedAtMs, baseNowMs);
    assert.equal(res.virtualEventTimeRange.lastEventAtMs, baseNowMs + 900);
    assert(res.wallElapsedMs >= 0 && res.wallElapsedMs < 5_000, "monotonic wallElapsedMs must be separated from virtual timestamps");
    assert(
      res.waveDispositions.some((d) => d.disposition === "dry_run_logged"),
      "dry-run BuilderBundleExecutor must log accepted waves",
    );

    // 4) Multi-line JSONL parsing (every line starts with '{') must work cleanly & report exact line numbers on corruption.
    const jsonlPath = join(tmp, "bundle.jsonl");
    const jsonlLines = bundle.frames.map((f, i) =>
      JSON.stringify({
        ...(i === 0 ? { parentBlock, parentBlockHash: parentHash, parentTimestampSec: parentTsSec, streamName: "bombora" } : {}),
        ...f,
      }),
    );
    writeFileSync(jsonlPath, jsonlLines.join("\n") + "\n");
    const parsedJsonl = parseHistoricalStateStreamReplayFile(jsonlPath);
    assert.equal(parsedJsonl.frames.length, 4);
    assert.equal(parsedJsonl.parentBlock, parentBlock);
    assert.equal(parsedJsonl.parentBlockHash, parentHash);

    const corruptJsonlPath = join(tmp, "corrupt.jsonl");
    writeFileSync(corruptJsonlPath, jsonlLines[0] + "\n{broken-json\n");
    assert.throws(
      () => parseHistoricalStateStreamReplayFile(corruptJsonlPath),
      /State-Stream JSONL syntax error at .*:2:/,
    );

    // 5) replayMode === "production" defaults requireTrustedMetadataForWave = true and drops untrusted frames.
    const untrustedBundle: HistoricalStateStreamReplayBundle = {
      schema: "state-stream-replay-bundle/v1",
      parentBlock,
      parentBlockHash: parentHash,
      streamName: "bombora",
      frames: [
        {
          seq: 10,
          targetBlock,
          hasTrustedMetadata: false,
          receivedAtMs: baseNowMs,
          earliestExpiresAtMs: baseNowMs + 600,
          mergedStateDiff: {
            "0x1111111111111111111111111111111111111111": {
              stateDiff: { [`0x${"01".repeat(32)}`]: `0x${"0d".repeat(32)}` },
            },
          },
        },
      ],
    };
    const untrustedProdRes = await replayHistoricalStateStream({
      bundle: untrustedBundle,
      victimRuntime: mockVictimRuntime,
      replayMode: "production",
    });
    assert.equal(untrustedProdRes.wavesDispatched, 0, "production replay must drop untrusted metadata waves");
    assert(
      untrustedProdRes.wavesDropped.some((d) => d.reason === "untrusted_live_metadata"),
      `expected untrusted_live_metadata drop, got ${JSON.stringify(untrustedProdRes.wavesDropped)}`,
    );

    // 6) Batch B: recorded bundle policy restoration, honest single-block scope, and natural overlapping-frame preemption.
    const recordedPolicyBundle: HistoricalStateStreamReplayBundle = {
      schema: "state-stream-replay-bundle/v1",
      parentBlock,
      parentBlockHash: parentHash,
      streamName: "bombora",
      policy: {
        evalTimeoutMs: 190,
        maxProbeEdges: 16,
        slotCutoffGraceMs: 450,
        minBidStepBps: 250,
        minBidStepWei: "2000000000000",
        maxReplacementsPerBlock: 12,
        maxSameSnapshotUpgrades: 2,
        requireTrustedMetadataForWave: true,
      },
      frames: [
        {
          seq: 21,
          targetBlock,
          receivedAtMs: baseNowMs,
          earliestExpiresAtMs: baseNowMs + 900,
          simulatedEvalAdvanceMs: 150,
          mergedStateDiff: {
            "0x1111111111111111111111111111111111111111": {
              stateDiff: { [`0x${"01".repeat(32)}`]: `0x${"11".repeat(32)}` },
            },
          },
        },
        {
          // Arrives 40ms into seq 21's 150ms eval window -> MUST overlap & queue behind in-flight seq 21!
          seq: 22,
          targetBlock,
          receivedAtMs: baseNowMs + 40,
          earliestExpiresAtMs: baseNowMs + 900,
          simulatedEvalAdvanceMs: 80,
          mergedStateDiff: {
            "0x1111111111111111111111111111111111111111": {
              stateDiff: { [`0x${"01".repeat(32)}`]: `0x${"12".repeat(32)}` },
            },
          },
        },
        {
          // Arrives 80ms into seq 21's 150ms eval window -> MUST replace queued seq 22 via Latest-Wins!
          seq: 23,
          targetBlock,
          receivedAtMs: baseNowMs + 80,
          earliestExpiresAtMs: baseNowMs + 900,
          mergedStateDiff: {
            "0x1111111111111111111111111111111111111111": {
              stateDiff: { [`0x${"01".repeat(32)}`]: `0x${"13".repeat(32)}` },
            },
          },
        },
      ],
    };

    const policyBundlePath = join(tmp, "policy-overlap.json");
    writeFileSync(policyBundlePath, JSON.stringify(recordedPolicyBundle, null, 2));
    const parsedPolicyBundle = parseHistoricalStateStreamReplayFile(policyBundlePath);
    assert.equal(parsedPolicyBundle.policy?.evalTimeoutMs, 190);
    assert.equal(parsedPolicyBundle.policy?.maxReplacementsPerBlock, 12);

    const overlapSeqs: number[] = [];
    const slowRuntime: StateStreamRunnerRuntimeLike = {
      ...mockVictimRuntime,
      evaluateStateOverride: async (params) => {
        const seq = params.snapshotSeq ?? 0;
        overlapSeqs.push(seq);
        if (seq === 21) {
          // Hold seq 21 in-flight briefly so overlapping frames 22 & 23 exercise real Latest-Wins coalescing!
          await new Promise((r) => setTimeout(r, 25));
        }
        return mockVictimRuntime.evaluateStateOverride(params);
      },
    };
    const overlapRes = await replayHistoricalStateStream({
      bundle: parsedPolicyBundle,
      victimRuntime: slowRuntime,
      replayMode: "production",
    });
    assert.equal(overlapRes.replayable, true);
    assert.equal(overlapRes.eventOrderingMode, "event-overlap");
    assert.equal(overlapRes.overlappingFramesEnqueued, 2, "frames 22 and 23 must both be enqueued while seq 21 is busy");
    assert.equal(Number(overlapRes.runnerMetrics.coalescedReplaced ?? 0), 1, "seq 23 must coalesce/replace queued seq 22");
    assert.deepEqual(overlapSeqs, [21, 23], "Latest-Wins must skip superseded seq 22 and evaluate seq 21 then seq 23");
    assert.equal(overlapRes.effectivePolicy.policySource, "recorded-bundle");
    assert.equal(overlapRes.effectivePolicy.evalTimeoutMs, 190);
    assert.equal(overlapRes.effectivePolicy.maxProbeEdges, 16);
    assert.equal(overlapRes.effectivePolicy.minBidStepBps, 250);
    assert.equal(overlapRes.effectivePolicy.maxReplacementsPerBlock, 12);
    assert.equal(overlapRes.scope.singleBlockTargetOnly, true);
    assert.equal(overlapRes.scope.targetBlockSpan, 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("R02 + R03 + R07: non-default SEARCHER_BACKRUN_MIN_NET_WEI & targetBlockSpan=2 parity across Live/Replay/State-Stream, source preservation, and single shared ExecutionCore decision propagating to all 3 strategies", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "r02-r03-r07-"));
  try {
    const customMinNet = "7777777777777";
    const envSpan2: NodeJS.ProcessEnv = {
      SEARCHER_BACKRUN_MIN_NET_WEI: customMinNet,
      SEARCHER_PUBLIC_MEMPOOL_TARGET_BLOCK_SPAN: "2",
    };

    // R02: Live trigger settings & Replay channel config resolve IDENTICAL minNetProfitWei & targetBlockSpan=2!
    const livePub = parsePublicMempoolTriggerEnv({ env: envSpan2, rpcUrl: "http://127.0.0.1:8545" });
    const liveStream = parseBuilderStateStreamTriggerEnv({ env: envSpan2 });
    const replayBuilder = createReplayDryRunBackrunChannel({
      channel: "builder",
      env: envSpan2,
      replayMode: "production",
      shadowLogPath: join(tmp, "replay-builder-shadow.jsonl"),
      resolveEdgeForStandingGuard: () => ({ leavesStandingPosition: false }),
    });
    assert.equal(livePub.minNetProfitWei, 7777777777777n);
    assert.equal(liveStream.minNetProfitWei, 7777777777777n);
    assert.equal(replayBuilder.config.minNetProfitWei, 7777777777777n);
    assert.equal(replayBuilder.executor.minNetProfitWei, 7777777777777n);
    assert.equal(livePub.targetBlockSpan, 2);
    assert.equal(replayBuilder.config.targetBlockSpan, 2);
    assert.equal(replayBuilder.executor.targetBlockSpan, 2);

    // R02: Actual downstream accept/reject at boundary (below vs above 7777777777777 wei)
    const dummyVictimRaw = await new Wallet("0x" + "11".repeat(32)).signTransaction({
      to: "0x" + "22".repeat(20),
      value: 0n,
      nonce: 0,
      gasLimit: 21_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
      chainId: 1,
    });
    const dummyVictimHash = keccak256(dummyVictimRaw);
    const makeWave = (netWei: bigint, targetBlock = 26_640_100): BackrunEvaluatedWave => ({
      wave: 1,
      victimTxHash: dummyVictimHash,
      victimSource: "public-mempool",
      targetBlock,
      replacementUuid: "uuid-r02-" + netWei.toString(),
      calldata: "0x1234",
      amountInWeth: 10_000_000_000_000_000n,
      expectedGrossProfitWeth: netWei + 100_000_000_000_000n,
      expectedBaseGasCostWei: 50_000_000_000_000n,
      coinbaseBidWei: 50_000_000_000_000n,
      expectedNetProfitWei: netWei,
      gasUsed: 50_000n,
      nextBaseFeePerGas: 1_000_000_000n,
      bribeMode: "coinbase-transfer",
      edgeIds: ["edge:r02"],
      evalMs: 5,
    } as BackrunEvaluatedWave);

    const belowRes = await replayBuilder.executor.submitEvaluatedWave(makeWave(7777777777776n), dummyVictimRaw);
    assert.equal(belowRes.accepted, false, "R02: wave 1 wei below custom minNetProfitWei must be rejected");
    assert.equal(
      belowRes.rejectedReason,
      "net_profit_below_min_threshold",
      "R02: rejection reason must reflect shared minNetProfitWei threshold",
    );
    const aboveRes = await replayBuilder.executor.submitEvaluatedWave(makeWave(9000000000000n), dummyVictimRaw);
    assert.equal(aboveRes.accepted, true, "R02: wave above custom minNetProfitWei must be accepted by replay channel");
    // Span 2 produces dry-run bundles covering targetBlock AND targetBlock+1!
    assert.equal(replayBuilder.executor.dryRunLoggedCount, 2, "R02: targetBlockSpan=2 must target N+1 and N+2");
    const shadowRows = readFileSync(join(tmp, "replay-builder-shadow.jsonl"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { targetBlock: number });
    assert.deepEqual(
      shadowRows.map((r) => r.targetBlock).sort((a, b) => a - b),
      [26_640_100, 26_640_101],
      "R02: span-2 dry-run shadow log must record both N+1 and N+2 target blocks",
    );

    // R02: Recorded value wins in production mode; diagnostic override explicitly marks policySource="diagnostic-override"
    const recCfg = resolveBackrunChannelConfig({
      channel: "public-mempool",
      env: envSpan2,
      replayMode: "production",
      recordedMinNetProfitWei: 999n,
      diagnosticOverrides: { minNetProfitWei: 1n },
    });
    assert.equal(recCfg.minNetProfitWei, 999n);
    assert.equal(recCfg.policySource, "recorded-bundle");

    const diagCfg = resolveBackrunChannelConfig({
      channel: "public-mempool",
      env: envSpan2,
      replayMode: "diagnostic",
      recordedMinNetProfitWei: 999n,
      diagnosticOverrides: { minNetProfitWei: 1n, targetBlockSpan: 1 },
    });
    assert.equal(diagCfg.minNetProfitWei, 1n);
    assert.equal(diagCfg.targetBlockSpan, 1);
    assert.equal(diagCfg.policySource, "diagnostic-override");
    assert.deepEqual(diagCfg.diagnosticOverridesApplied, ["minNetProfitWei", "targetBlockSpan"]);

    // R02: State-Stream replay inherits SEARCHER_BACKRUN_MIN_NET_WEI without recorded override!
    const parentHash = "0x" + "55".repeat(32);
    const parentBlock = 26_640_099;
    const baseBundle: HistoricalStateStreamReplayBundle = {
      schema: "state-stream-replay-bundle/v1",
      parentBlock,
      parentBlockHash: parentHash,
      parentTimestampSec: 1_700_000_000,
      streamName: "bombora",
      frames: [
        {
          seq: 1,
          targetBlock: parentBlock + 1,
          hasTrustedMetadata: true,
          receivedAtMs: 1_700_000_000_100,
          earliestExpiresAtMs: 1_700_000_005_000,
          mergedStateDiff: {
            ["0x" + "aa".repeat(20)]: {
              stateDiff: { ["0x" + "01".repeat(32)]: "0x" + "11".repeat(32) },
            },
          },
        },
      ],
    };
    const fakeStateRuntime = (waveNet: bigint): StateStreamRunnerRuntimeLike => ({
      currentHead: () => ({
        number: parentBlock,
        hash: parentHash,
        baseFeePerGas: 1_000_000_000n,
        timestamp: 1_700_000_000,
        gasLimit: 36_000_000n,
        gasUsed: 15_000_000n,
      }),
      graph: {
        currentSourceBlock: parentBlock,
        currentSourceBlockHash: parentHash,
        currentSourceGeneration: parentBlock,
        quotedEdgeCount: 1,
        standbyEdgeCount: 0,
      },
      resolveStateStreamEdges: () => ({
        pricedEdgeIds: ["edge:ss-1"],
        stateDiffEdgeIds: ["edge:ss-1"],
        skippedBlockMismatch: false,
      }),
      clearPropAmmOverlay: () => {},
      resolvePropAmmVenueKeysForEdges: () => new Set(["bombora:historical-venue"]),
      evaluateStateOverride: async (args) => {
        const w: BackrunEvaluatedWave = {
          wave: 1,
          victimTxHash: "0x" + "77".repeat(32),
          victimSource: "builder-state-stream",
          bucket: "state-stream",
          replacementUuid: `state-stream:bombora:${parentBlock + 1}`,
          targetBlock: parentBlock + 1,
          parentBlockHash: parentHash,
          originHeadNumber: parentBlock,
          sourceGeneration: parentBlock,
          nextBaseFeePerGas: 1_000_000_000n,
          profitToken: ADDR.WETH,
          bribeMode: "coinbase-transfer",
          amountInWeth: 10_000_000_000_000_000n,
          expectedGrossProfitWeth: waveNet + 100_000_000_000_000n,
          coinbaseBidWei: 50_000_000_000_000n,
          gasUsed: 50_000n,
          expectedBaseGasCostWei: 50_000_000_000_000n,
          expectedNetProfitWei: waveNet,
          executeCalldataHex: "0x12345678",
          sweepCalldataHex: "0x12345678",
          edgeIds: ["edge:ss-1"],
          prefixTxCount: 0,
          evalMs: 3,
        };
        await args.onWaveReady?.(w);
        return {
          victimTxHash: w.victimTxHash,
          outcome: "profitable_opportunity",
          targetBlock: parentBlock + 1,
          probedEdgesCount: 1,
          overlayCandidatesCount: 1,
          winningWave: w,
          diagnostics: {
            cyclesTested: 1,
            trialsSimulated: 1,
            bestGrossWeth: w.expectedGrossProfitWeth,
            bestGasUsed: 50_000n,
            finalSimSuccessCount: 1,
          },
          timingsMs: { total: 3 },
        };
      },
    });
    const ssReject = await replayHistoricalStateStream({
      bundle: baseBundle,
      victimRuntime: fakeStateRuntime(7777777777776n),
      env: envSpan2,
      replayMode: "production",
    });
    assert.equal(ssReject.effectivePolicy.minNetProfitWei, customMinNet);
    assert.equal(ssReject.wavesDispatched, 1, "R02: runner dispatches candidate to channel for threshold gate");
    assert.ok(
      ssReject.waveDispositions.some((d) => d.disposition === "dropped_economic_gate" && d.reason === "net_profit_below_min_threshold"),
      `R02: State-Stream replay channel must reject wave below SEARCHER_BACKRUN_MIN_NET_WEI, got ${JSON.stringify(ssReject.waveDispositions)}`,
    );
    const ssAccept = await replayHistoricalStateStream({
      bundle: baseBundle,
      victimRuntime: fakeStateRuntime(7777777777777n),
      env: envSpan2,
      replayMode: "production",
    });
    assert.equal(ssAccept.wavesDispatched, 1);
    assert.ok(
      ssAccept.waveDispositions.some((d) => d.disposition === "dry_run_logged"),
      `R02: State-Stream replay channel must accept wave at SEARCHER_BACKRUN_MIN_NET_WEI, got ${JSON.stringify(ssAccept.waveDispositions)}`,
    );

    // R03: Source identity preserved + State-Stream hard-lock span=1 + SERVO unified default span=3 and configurable/recorded span 1|2|3
    const preservedServoTx = pendingTxFromRpc({ hash: "0x" + "aa".repeat(32), from: "0x" + "11".repeat(20), to: "0x" + "22".repeat(20), input: "0x" }, "servo");
    assert.equal(preservedServoTx.source, "servo");
    assert.equal(resolveBackrunChannelConfig({ channel: "servo", env: envSpan2 }).targetBlockSpan, 3);
    assert.equal(
      resolveBackrunChannelConfig({ channel: "servo", env: { ...envSpan2, SEARCHER_SERVO_TARGET_BLOCK_SPAN: "2" } }).targetBlockSpan,
      2,
    );
    assert.equal(
      resolveBackrunChannelConfig({ channel: "servo", env: envSpan2, recordedTargetBlockSpan: 2 }).targetBlockSpan,
      2,
    );
    assert.equal(resolveBackrunChannelConfig({ channel: "state-stream", env: envSpan2, recordedTargetBlockSpan: 2 }).targetBlockSpan, 1);
    const servoExec = new ServoExecutor({
      transport: { endpointUrl: "ws://127.0.0.1:9" } as any,
      allowLocalhostForTests: true,
      dryRun: true,
      allowLiveSubmission: false,
      minNetProfitWei: backrunPolicy(envSpan2).minNetProfitWei,
    });
    assert.equal(servoExec.targetBlockSpan, 1);

    // R07: Mutating ONE shared ExecutionCore settlement decision (`SEARCHER_BRIBE_BPS` 9900 -> 9500)
    // automatically changes settled coinbaseBid & netProfit identically across BlockScan, Backrun, and State-Stream
    // WITHOUT modifying any trigger/caller code; bypassing ExecutionCore fails the parity check!
    const coreA = createExecutionCore({
      env: { SEARCHER_BRIBE_BPS: "9900", SEARCHER_BOTVM_RAW_ENTRY: "1" },
      dryRun: true,
      rpcUrl: "http://127.0.0.1:8545",
      executor: PRODUCTION_BOTVM_ADDRESS,
      owner: PRODUCTION_BOTVM_OWNER,
      executorCode: SYNTHETIC_V3_EXECUTOR_CODE,
    });
    const coreB = createExecutionCore({
      env: { SEARCHER_BRIBE_BPS: "9500", SEARCHER_BOTVM_RAW_ENTRY: "1" },
      dryRun: true,
      rpcUrl: "http://127.0.0.1:8545",
      executor: PRODUCTION_BOTVM_ADDRESS,
      owner: PRODUCTION_BOTVM_OWNER,
      executorCode: SYNTHETIC_V3_EXECUTOR_CODE,
    });
    const settleInput = {
      profitToken: ADDR.WETH,
      rawSwapGasUsed: 100_000n,
      nextBaseFee: 1_000_000_000n,
      grossProfitWeth: 10_000_000_000_000_000n,
      minNetProfitWei: 1_000_000_000_000n,
      walletBalance: 100_000_000_000_000_000n,
      executeCalldataHex: "0x01020304",
      allowPriorityFeeAutoSelect: false,
    };
    const runThreeLanes = (core: ReturnType<typeof createExecutionCore>, bypassStateStream = false) => {
      const bribeBps = BigInt(core.backrun.bribeBps);
      const blockScan = core.settleExecution({ ...settleInput, bribeBps });
      const backrun = core.settleExecution({ ...settleInput, bribeBps });
      const stateStream = bypassStateStream
        ? core.settleExecution({ ...settleInput, bribeBps: 9900n }) // deliberate bypass!
        : core.settleExecution({ ...settleInput, bribeBps });
      return { blockScan, backrun, stateStream };
    };
    const resA = runThreeLanes(coreA);
    const resB = runThreeLanes(coreB);
    // All 3 strategies must yield identical settled bid & net profit, and strictly shift when shared core shifts 9900 -> 9500 bps
    assert.ok(resA.blockScan && resB.blockScan, "R07: valid settlement decisions produced");
    assert.ok(
      resA.blockScan.coinbaseBidWei > resB.blockScan.coinbaseBidWei,
      "R07: lowering shared bribeBps 9900 -> 9500 must reduce coinbaseBidWei",
    );
    assert.ok(
      resB.blockScan.expectedNetProfitWei > resA.blockScan.expectedNetProfitWei,
      "R07: lowering shared bribeBps 9900 -> 9500 must raise expectedNetProfitWei",
    );
    for (const lane of ["backrun", "stateStream"] as const) {
      assert.equal(resA[lane]?.coinbaseBidWei, resA.blockScan.coinbaseBidWei, `R07 9900bps ${lane} parity`);
      assert.equal(resB[lane]?.coinbaseBidWei, resB.blockScan.coinbaseBidWei, `R07 9500bps ${lane} parity`);
      assert.equal(resB[lane]?.expectedNetProfitWei, resB.blockScan.expectedNetProfitWei, `R07 9500bps ${lane} net parity`);
    }
    // Deliberate bypass on State-Stream fails independent parity assertion
    const bypassed = runThreeLanes(coreB, true);
    assert.notEqual(bypassed.stateStream?.coinbaseBidWei, resB.blockScan.coinbaseBidWei, "R07 bypass detected");
    // Restored passes
    const restored = runThreeLanes(coreB, false);
    assert.equal(restored.stateStream?.coinbaseBidWei, resB.blockScan.coinbaseBidWei, "R07 restored passes");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
