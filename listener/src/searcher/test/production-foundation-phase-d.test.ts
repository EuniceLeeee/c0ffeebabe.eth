import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ADDR } from "../../shared/constants/addresses.js";
import {
  REQUIRED_FOUNDATION_GATE_ANCHORS,
  REQUIRED_FOUNDATION_GATE_TEST_FILES,
  assertProtocolAcceptanceLaunchReady,
  classifyAcceptanceInvalidationScope,
  computeAcceptanceCapabilityFingerprints,
  computeFamilySemanticDigest,
  diffAcceptanceWork,
  mergeVerifiedCapabilityFingerprints,
  readAcceptanceReceipt,
  verifyRequiredFoundationGateRun,
  writeAcceptanceReceiptAtomic,
} from "../protocol-acceptance-guard-core.mjs";
import { ensureReleaseProtocolAcceptance } from "../../../../scripts/ensure-release-protocol-acceptance.mjs";
import { executionBoundaryViolations } from "./execution-boundary.js";
import { createExecutionLegSessionHandle } from "../execution/execution-leg-session.js";
import { resolveExecutionLegOptimization } from "../execution/execution-leg-policy.js";
import {
  evaluateVerifiedSettlement,
  settleVerifiedExecution,
} from "../execution/execution-settlement.js";
import { backrunTargets } from "../execution/backrun-targets.js";
import type { BackrunEvaluatedWave } from "../backrun/victim-evaluator.js";
import type { StrictProductionRuntimeSession } from "../strict-production-runtime-session.js";
import type { CanonicalSource } from "../venues/adapter-request-program.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { blockScanEdgeKey } from "../venues/blockscan-state-capability.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const LISTENER_SRC_ROOT = resolve(__dirname, "../..");

test("Phase D: all 7 intentional-break negative cases are blocked by AST boundary guards and session isolation", async () => {
  // 1) Missing execution optimization: Backrun/State-Stream reverting to openStageBProbeSession or hand-assembled flags
  const break1a = executionBoundaryViolations(
    "src/searcher/runtime/backrun-victim-runtime.ts",
    `export async function bad(rt: any) { return rt.openStageBProbeSession(); }`,
  );
  assert(
    break1a.some((v) => v.includes("openStageBProbeSession")),
    `Case 1a must reject openStageBProbeSession: ${break1a.join("; ")}`,
  );
  const break1b = executionBoundaryViolations(
    "src/searcher/backrun/backrun-route-compiler.ts",
    `export const bad = { persistentEnsureAllowance: false, elideEnclosingFlowBoundaryChecks: false };`,
  );
  assert(
    break1b.some((v) => v.includes("persistentEnsureAllowance")),
    `Case 1b must reject hand-assembled optimization flags: ${break1b.join("; ")}`,
  );

  // 2) Treating QuoteProbe as formal Execution by forging ExecutionLegSession brand outside execution-leg-session.ts
  const break2 = executionBoundaryViolations(
    "src/searcher/claim/claim-exit-planner.ts",
    `import { brandExecutionLegSession } from "../execution/execution-leg-policy.js";
     export function bad(probe: any) { return brandExecutionLegSession(probe); }`,
  );
  assert(
    break2.some((v) => v.includes("brandExecutionLegSession")),
    `Case 2 must reject brand forgery outside execution-leg-session.ts: ${break2.join("; ")}`,
  );

  // 3) Bypassing formal exact-execution authority via compileSqlTrialLegs / startupPriceSessions / buildRuntimeAmountLeg
  const break3 = executionBoundaryViolations(
    "src/searcher/backrun/backrun-route-compiler.ts",
    `import { compileSqlTrialLegs } from "../venues/selector-native-sql-trial.js";
     import { startupPriceSessions } from "../sql-startup-price-sessions.js";
     export function bad(x: any) { return [compileSqlTrialLegs(x), startupPriceSessions(x), x.buildRuntimeAmountLeg("e")]; }`,
  );
  assert(break3.some((v) => v.includes("compileSqlTrialLegs")), "Case 3 must reject compileSqlTrialLegs");
  assert(break3.some((v) => v.includes("startupPriceSessions")), "Case 3 must reject startupPriceSessions");
  assert(break3.some((v) => v.includes("buildRuntimeAmountLeg")), "Case 3 must reject raw buildRuntimeAmountLeg");

  // 4) Quote vs Execution policy isolation: quote-probe NEVER enables execution-only optimizations
  const quoteOpt = resolveExecutionLegOptimization({ purpose: "quote-probe", isCredit: false });
  const execOpt = resolveExecutionLegOptimization({ purpose: "execution-flow", isCredit: false });
  assert(quoteOpt !== undefined && execOpt !== undefined);
  assert.equal(quoteOpt.persistentEnsureAllowance ?? false, false);
  assert.equal(quoteOpt.elideEnclosingFlowBoundaryChecks ?? false, false);
  assert.equal(execOpt.persistentEnsureAllowance, true);
  assert.equal(execOpt.elideEnclosingFlowBoundaryChecks, true);

  // 5) Stale source/generation & executor isolation: ExecutionLegSession keys strictly by (number, hash, generation, executor)
  const testEdge: TokenEdge = {
    instanceKey: "phase-d-edge-1",
    target: "0x2222222222222222222222222222222222222222",
    tokenIn: ADDR.WETH,
    tokenOut: ADDR.USDC,
    protocol: "test-dex",
    feeBps: 5,
    kind: "swap",
    slotKind: "swap",
    leavesStandingPosition: false,
  } as unknown as TokenEdge;
  const testEdgeId = blockScanEdgeKey(testEdge);
  const executorA = "0x1111111111111111111111111111111111111111";
  const executorB = "0x3333333333333333333333333333333333333333";

  let openCalls = 0;
  const makeStubSession = (programHex: string): StrictProductionRuntimeSession =>
    ({
      edges: [testEdge],
      executionVariantIds: () => ["v1"],
      ownsExecutionVariant: (_e: TokenEdge, v: string) => v === "v1",
      confirmExecutionVariant: () => {},
      buildRuntimeAmountLeg: () => ({
        actionAdapterId: "test-adapter",
        tokenIn: ADDR.WETH,
        tokenOut: ADDR.USDC,
        program: programHex,
      }),
      close: async () => {},
    }) as unknown as StrictProductionRuntimeSession;

  const src1: CanonicalSource = { number: 26_640_000, hash: `0x${"11".repeat(32)}`, generation: 1 };
  const src2: CanonicalSource = { number: 26_640_001, hash: `0x${"22".repeat(32)}`, generation: 2 };
  const h1 = createExecutionLegSessionHandle({
    source: src1,
    executor: executorA,
    openExactSession: async () => {
      openCalls++;
      return makeStubSession("0x0101");
    },
  });
  const h2 = createExecutionLegSessionHandle({
    source: src2,
    executor: executorA,
    openExactSession: async () => {
      openCalls++;
      return makeStubSession("0x0202");
    },
  });
  await h1.prepareEdges(new Set([testEdgeId]));
  await h2.prepareEdges(new Set([testEdgeId]));
  const s1 = h1.sessionFor(testEdge);
  const s2 = h2.sessionFor(testEdge);
  assert(s1 && s2);
  assert.notEqual(s1.source.hash, s2.source.hash);
  const leg1 = s1.compileExecutionLeg({ edge: testEdge, executor: executorA, runtimeEvidence: [] });
  const leg2 = s2.compileExecutionLeg({ edge: testEdge, executor: executorA, runtimeEvidence: [] });
  assert.equal(leg1?.program, "0x0101");
  assert.equal(leg2?.program, "0x0202");
  assert.equal(openCalls, 2);
  assert.throws(
    () => s1.compileExecutionLeg({ edge: testEdge, executor: executorB, runtimeEvidence: [] }),
    /execution leg session mismatch/,
    "Case 5 must fail closed on wrong executor",
  );
  await h1.close();
  await h2.close();

  // 6) Claim missing runFinalSimWithLowering or settleVerifiedExecution
  const break6 = executionBoundaryViolations(
    "src/searcher/claim/claim-candidate-source.ts",
    `export async function evaluateClaimOpportunities() { return null; }`,
  );
  assert(break6.some((v) => v.includes("runFinalSimWithLowering")), "Case 6 must catch missing Claim lowering");
  assert(break6.some((v) => v.includes("settleVerifiedExecution")), "Case 6 must catch missing Claim settlement");

  // 7) Replay / production-runtime using independent payment math or dropping replay constraint/release guards
  const break7a = executionBoundaryViolations(
    "src/searcher/live-dryrun-replay-cli.ts",
    `import { computeSubmissionFees, planWethPayment } from "../shared/submission-fees.js";
     export function bad() { return [computeSubmissionFees, planWethPayment]; }`,
  );
  assert(break7a.some((v) => v.includes("computeSubmissionFees")), "Case 7a must reject independent payment math in replay");
  assert(break7a.some((v) => v.includes("planWethPayment")), "Case 7a must reject planWethPayment in replay");
  assert(
    break7a.some((v) => v.includes("collectAndValidateReplayOverrides")),
    "Case 7a must require collectAndValidateReplayOverrides in replay CLI",
  );
  assert(
    break7a.some((v) => v.includes("resolveRuntimeCodeRoot")),
    "Case 7a must require resolveRuntimeCodeRoot in replay CLI",
  );

  const break7b = executionBoundaryViolations(
    "src/searcher/production-runtime.ts",
    `import { selectOptimalWethBribeMode } from "../shared/coinbase-bribe.js";
     export function bad() { return selectOptimalWethBribeMode; }`,
  );
  assert(
    break7b.some((v) => v.includes("selectOptimalWethBribeMode")),
    "Case 7b must reject independent bribe math in production-runtime",
  );

  // 8) Direct planExecutionPayment bypass in BlockScan / Backrun / BackrunTargets must be rejected by AST guard
  for (const laneFile of [
    "src/searcher/runtime/live-blockscan-runtime.ts",
    "src/searcher/backrun/victim-evaluator.ts",
    "src/searcher/execution/backrun-targets.ts",
  ]) {
    const bypass = executionBoundaryViolations(
      laneFile,
      `import { planExecutionPayment } from "../../shared/submission-fees.js";
       export function bad(x: any) { return planExecutionPayment(x); }`,
    );
    assert(
      bypass.some((v) => v.includes("planExecutionPayment")),
      `${laneFile} must be blocked from bypassing execution-settlement via raw planExecutionPayment`,
    );
  }

  // 9) Behavioral settlement parity: wallet balance missing vs unaffordable vs affordable + multi-block target repricing
  const missingBal = evaluateVerifiedSettlement({
    profitToken: ADDR.WETH,
    rawSwapGasUsed: 150_000n,
    nextBaseFee: 100_000_000n,
    grossProfitWeth: 5_000_000_000_000_000n,
    minNetProfitWei: 1_000_000_000_000n,
    bribeBps: 9500n,
    walletBalance: undefined,
    executeCalldataHex: "0x12345678",
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
  });
  assert.equal(missingBal.ok, false);
  assert.equal(missingBal.reason, "wallet_balance_unavailable");

  const negFloor = settleVerifiedExecution({
    profitToken: ADDR.WETH,
    rawSwapGasUsed: 150_000n,
    nextBaseFee: 100_000_000n,
    grossProfitWeth: 5_000_000_000_000_000n,
    minNetProfitWei: 1_000_000_000_000n,
    bribeBps: 9500n,
    walletBalance: 100_000_000_000_000_000n,
    walletFloorWei: -1n,
    executeCalldataHex: "0x12345678",
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
  });
  assert.equal(negFloor, null, "negative walletFloorWei must fail closed");

  const settled = evaluateVerifiedSettlement({
    profitToken: ADDR.WETH,
    rawSwapGasUsed: 150_000n,
    nextBaseFee: 100_000_000n,
    grossProfitWeth: 5_000_000_000_000_000n,
    minNetProfitWei: 1_000_000_000_000n,
    bribeBps: 9500n,
    walletBalance: 100_000_000_000_000_000n,
    executeCalldataHex: "0x12345678",
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
  });
  assert.equal(settled.ok, true);
  assert(settled.decision.expectedNetProfitWei >= 1_000_000_000_000n);
  const sampleWave: BackrunEvaluatedWave = {
    wave: 1,
    victimTxHash: `0x${"aa".repeat(32)}`,
    targetBlock: 26_640_894,
    replacementUuid: `0x${"aa".repeat(32)}:26640894`,
    edgeIds: ["edge:1"],
    amountInWeth: 20_000_000_000_000_000n,
    profitToken: ADDR.WETH,
    wethPayment: settled.decision.wethPayment,
    bribeMode: settled.decision.bribeMode,
    maxPriorityFeePerGas: settled.decision.maxPriorityFeePerGas,
    executeCalldataHex: "0x12345678",
    sweepCalldataHex: "0x12345678",
    expectedGrossProfitWeth: 5_000_000_000_000_000n,
    expectedBaseGasCostWei: settled.decision.baseGasCostWei,
    coinbaseBidWei: settled.decision.coinbaseBidWei,
    expectedNetProfitWei: settled.decision.expectedNetProfitWei,
    gasUsed: settled.decision.totalGasUsed,
    nextBaseFeePerGas: 100_000_000n,
    evalMs: 5,
  };
  const repriced = backrunTargets(sampleWave, 2, 1_000_000_000_000n);
  assert.equal(repriced.length, 2, "backrunTargets must reprice N+2 through unified settleVerifiedExecution");
  assert.equal(repriced[1]!.targetBlock, 26_640_895);
});

test("Phase D: Acceptance Dependency Fingerprints track real repo capabilities and classify targeted invalidation accurately", () => {
  // 1) Real workspace listener/src scan
  const realFp = computeAcceptanceCapabilityFingerprints(LISTENER_SRC_ROOT);
  const realFpRepeat = computeAcceptanceCapabilityFingerprints(LISTENER_SRC_ROOT);
  assert.equal(realFp.schemaVersion, 1);
  assert.equal(realFp.overallSha256, realFpRepeat.overallSha256);
  for (const cap of [
    "compiler",
    "optimizationPolicy",
    "lowering",
    "settlement",
    "sizing",
    "touch",
    "pricing",
    "evidence",
  ] as const) {
    assert.match(realFp.capabilities[cap], /^[a-f0-9]{64}$/, `${cap} digest must be 64-hex sha256`);
    assert(realFp.fileCounts[cap] >= 1, `${cap} must track >= 1 real production file`);
  }
  assert(
    realFp.trackedFiles.touch.includes("searcher/pool-leg-refresh.ts"),
    "touch capability fingerprint must track pool-leg-refresh.ts",
  );
  assert(
    realFp.trackedFiles.touch.includes("searcher/runtime/backrun-victim-runtime.ts"),
    "touch capability fingerprint must track runtime/backrun-victim-runtime.ts",
  );
  assert(
    !realFp.trackedFiles.touch.includes("searcher/venues/shared-touched.json"),
    "retired venues/shared-touched.json must not be tracked in touch capability fingerprint",
  );
  assert(
    realFp.trackedFiles.touch.includes("searcher/sql-pool-leg-resolver.ts"),
    "touch capability fingerprint must track sql-pool-leg-resolver.ts",
  );
  assert(
    realFp.trackedFiles.touch.includes("searcher/sql-oracle-touch-dependencies.ts"),
    "touch capability fingerprint must track sql-oracle-touch-dependencies.ts",
  );
  assert(
    realFp.trackedFiles.touch.includes("searcher/venues/production-pool-log-scopes.ts"),
    "touch capability fingerprint must track venues/production-pool-log-scopes.ts",
  );
  assert(
    realFp.trackedFiles.touch.includes("searcher/rule4-causal-precision-replay.ts"),
    "touch capability fingerprint must track rule4-causal-precision-replay.ts",
  );
  assert(
    realFp.trackedFiles.sizing.includes("searcher/backrun/victim-evaluator.ts"),
    "sizing capability fingerprint must track backrun/victim-evaluator.ts",
  );
  assert(
    realFp.trackedFiles.sizing.includes("searcher/simulator/eth-simulate-v1.ts"),
    "sizing capability fingerprint must track simulator/eth-simulate-v1.ts",
  );
  assert(
    realFp.trackedFiles.evidence.includes("searcher/runtime/builder-state-stream-trigger.ts"),
    "evidence capability fingerprint must track runtime/builder-state-stream-trigger.ts",
  );
  assert(
    realFp.trackedFiles.evidence.includes("searcher/live-dryrun-replay-cli.ts"),
    "evidence capability fingerprint must track live-dryrun-replay-cli.ts",
  );
  assert(
    realFp.trackedFiles.evidence.includes("repo:scripts/export-live-readonly-snapshot.mjs"),
    "evidence capability fingerprint must track repo:scripts/export-live-readonly-snapshot.mjs",
  );
  const noopReal = classifyAcceptanceInvalidationScope(realFp, realFpRepeat);
  assert.equal(noopReal.coldStart, false);
  assert.deepEqual(noopReal.changedCapabilities, []);
  assert.deepEqual(noopReal.invalidatedGates, []);
  assert.equal(noopReal.requiresFullFamilyReacceptance, false);

  // Verify diffAcceptanceWork consumes capabilityFingerprints directly
  const diffClean = diffAcceptanceWork({
    venuesRoot: join(LISTENER_SRC_ROOT, "searcher/venues/selector-native"),
    receipt: {
      schemaVersion: 1,
      tableAnchorBlock: 26_640_000,
      tableAnchorBlockHash: `0x${"11".repeat(32)}`,
      tableUpdatedAtMs: Date.now(),
      refreshIntervalBlocks: 14400,
      capabilityFingerprints: realFp,
      families: {},
    },
    currentHead: 26_640_100,
    listenerSrcRoot: LISTENER_SRC_ROOT,
  });
  assert.deepEqual(diffClean.capabilityInvalidation?.changedCapabilities, []);

  // 2) Synthetic tree targeted invalidation + transitive import discovery + zero false invalidation
  const tmp = mkdtempSync(join(tmpdir(), "phase-d-acc-fp-"));
  const writeRel = (rel: string, content: string) => {
    const abs = join(tmp, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  };
  try {
    writeRel("searcher/venues/declarative-execution.ts", "export const compilerV = 1;\n");
    writeRel("searcher/execution/execution-leg-policy.ts", "export const policyV = 1;\n");
    writeRel("shared/executor/botvm-static-lowering.ts", "export const lowerV = 1;\n");
    writeRel("searcher/execution/execution-settlement.ts", "export const settleV = 1;\n");
    writeRel("searcher/simulator/sim-amount-search.ts", "export const sizeV = 1;\n");
    writeRel("searcher/backrun/victim-touch.ts", "export const touchV = 1;\n");
    writeRel("searcher/live-sql-pricing-admission.ts", "export const priceV = 1;\n");
    writeRel("searcher/orderflow/observed-orderflow-journal.ts", "export const evV = 1;\n");
    writeRel("searcher/events.ts", "export const logV = 1;\n");
    writeRel("searcher/main.ts", "export const mainV = 1;\n");

    const base = computeAcceptanceCapabilityFingerprints(tmp);

    // Cold start invalidates all 8 capabilities.
    const cold = classifyAcceptanceInvalidationScope(null, base);
    assert.equal(cold.coldStart, true);
    assert.equal(cold.changedCapabilities.length, 8);
    assert.equal(cold.requiresFullFamilyReacceptance, true);

    // Unrelated log/CLI edits cause ZERO invalidations!
    writeRel("searcher/events.ts", "export const logV = 2;\n");
    writeRel("searcher/main.ts", "export const mainV = 2;\n");
    const afterLogEdit = computeAcceptanceCapabilityFingerprints(tmp);
    const logScope = classifyAcceptanceInvalidationScope(base, afterLogEdit);
    assert.deepEqual(logScope.changedCapabilities, []);
    assert.deepEqual(logScope.invalidatedGates, []);
    assert.equal(logScope.requiresFullFamilyReacceptance, false);

    // Settlement-only edit invalidates settlement-parity + execution-parity (NOT full family Gate 1/2!).
    writeRel("searcher/execution/execution-settlement.ts", "export const settleV = 2;\n");
    const afterSettle = computeAcceptanceCapabilityFingerprints(tmp);
    const settleScope = classifyAcceptanceInvalidationScope(afterLogEdit, afterSettle);
    assert.deepEqual(settleScope.changedCapabilities, ["settlement"]);
    assert.deepEqual(settleScope.invalidatedGates, ["execution-parity", "settlement-parity"]);
    assert.equal(settleScope.requiresFullFamilyReacceptance, false);

    // Lowering-only edit invalidates lowering-parity + execution-parity.
    writeRel("shared/executor/botvm-static-lowering.ts", "export const lowerV = 2;\n");
    const afterLower = computeAcceptanceCapabilityFingerprints(tmp);
    const lowerScope = classifyAcceptanceInvalidationScope(afterSettle, afterLower);
    assert.deepEqual(lowerScope.changedCapabilities, ["lowering"]);
    assert.deepEqual(lowerScope.invalidatedGates, ["execution-parity", "lowering-parity"]);
    assert.equal(lowerScope.requiresFullFamilyReacceptance, false);

    // Touch-only edit invalidates gate4-touch and requires real Gate 4 + Rule 4.3 re-acceptance (never unit-test stamping).
    writeRel("searcher/backrun/victim-touch.ts", "export const touchV = 2;\n");
    const afterTouch = computeAcceptanceCapabilityFingerprints(tmp);
    const touchScope = classifyAcceptanceInvalidationScope(afterLower, afterTouch);
    assert.deepEqual(touchScope.changedCapabilities, ["touch"]);
    assert.deepEqual(touchScope.invalidatedGates, ["gate4-touch"]);
    assert.equal(touchScope.requiresFullFamilyReacceptance, true);

    // Transitive import discovery: adding a helper imported by execution-leg-policy.ts is picked up automatically!
    writeRel("searcher/execution/execution-leg-policy-helper.ts", "export const helperV = 1;\n");
    writeRel(
      "searcher/execution/execution-leg-policy.ts",
      'import { helperV } from "./execution-leg-policy-helper.js";\nexport const policyV = helperV;\n',
    );
    const afterHelperAdd = computeAcceptanceCapabilityFingerprints(tmp);
    assert(
      afterHelperAdd.trackedFiles.optimizationPolicy.includes(
        "searcher/execution/execution-leg-policy-helper.ts",
      ),
      "transitive helper file must be auto-tracked without manual file list updates",
    );
    const helperScope = classifyAcceptanceInvalidationScope(afterTouch, afterHelperAdd);
    assert.deepEqual(helperScope.changedCapabilities, ["optimizationPolicy"]);
    assert.deepEqual(helperScope.invalidatedGates, ["execution-parity", "gate3-execution"]);
    assert.equal(helperScope.requiresFullFamilyReacceptance, false);

    // Subsequent edit ONLY inside the newly added transitive helper still invalidates optimizationPolicy!
    writeRel("searcher/execution/execution-leg-policy-helper.ts", "export const helperV = 2;\n");
    const afterHelperEdit = computeAcceptanceCapabilityFingerprints(tmp);
    const helperEditScope = classifyAcceptanceInvalidationScope(afterHelperAdd, afterHelperEdit);
    assert.deepEqual(helperEditScope.changedCapabilities, ["optimizationPolicy"]);

    // Compiler change requires full family re-acceptance.
    writeRel("searcher/venues/declarative-execution.ts", "export const compilerV = 2;\n");
    const afterCompiler = computeAcceptanceCapabilityFingerprints(tmp);
    const compilerScope = classifyAcceptanceInvalidationScope(afterHelperEdit, afterCompiler);
    assert.deepEqual(compilerScope.changedCapabilities, ["compiler"]);
    assert.equal(compilerScope.requiresFullFamilyReacceptance, true);
    assert(compilerScope.invalidatedGates.includes("gate2-pricing"));
    assert(compilerScope.invalidatedGates.includes("gate3-execution"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Batch A D2 closed-loop: mutating Sizing or Compiler capability fingerprint triggers real verification, blocks on failure, stamps receipt on pass, and skips redundant reruns", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "phase-d-ensure-cap-"));
  try {
    const venuesRoot = join(tmp, "venues");
    const familyDir = join(venuesRoot, "selector-deadbeef-family");
    mkdirSync(join(familyDir, "programs"), { recursive: true });
    writeFileSync(
      join(familyDir, "selector-deadbeef.json"),
      JSON.stringify({
        selector: "0xdeadbeef",
        domain: "swap",
        activation: { enabled: true, envKey: "SEARCHER_FAMILY_SELECTOR_DEADBEEF_ENABLED" },
      }),
    );
    writeFileSync(join(familyDir, "edge-discovery.json"), JSON.stringify({ version: 1 }));
    writeFileSync(join(familyDir, "programs", "swap.program.json"), JSON.stringify({ id: "swap-v1" }));

    const semanticDigest = computeFamilySemanticDigest(familyDir);
    const currentFp = computeAcceptanceCapabilityFingerprints(LISTENER_SRC_ROOT);
    const acceptanceRoot = join(tmp, "acceptance");
    const receiptPath = join(acceptanceRoot, "protocol-acceptance-receipt.json");
    const head = 26_641_000;

    const writeReceiptWithCaps = (capOverride: Record<string, string>) => {
      writeAcceptanceReceiptAtomic(receiptPath, {
        schemaVersion: 1,
        tableAnchorBlock: head - 10,
        tableAnchorBlockHash: `0x${"ab".repeat(32)}`,
        tableUpdatedAtMs: Date.now(),
        refreshIntervalBlocks: 14400,
        capabilityFingerprints: {
          ...currentFp,
          capabilities: {
            ...currentFp.capabilities,
            ...capOverride,
          },
        },
        families: {
          "0xdeadbeef": {
            selector: "0xdeadbeef",
            semanticDigest,
            status: "PASS",
            verifiedAtMs: Date.now(),
            anchorBlock: head - 10,
            metrics: {
              selectorTxCount: 10,
              physicalExcludedTxCount: 0,
              validSelectorTxCount: 10,
              coveredTxCount: 10,
              txDiscoveryPct: 100,
              discoveredEdges: 10,
              objectiveExcludedEdges: 0,
              effectiveQuotableEdges: 10,
              quotedEdges: 10,
              effectiveQuotedPct: 100,
              allProgramsVerified: true,
              refreshCompletenessOk: true,
            },
            programs: [],
            failureReasons: [],
          },
        },
      });
    };

    // 1. Mutate ONLY `sizing` capability fingerprint -> failing targeted check MUST throw fail-closed
    // AND MUST NOT stamp stale receipt!
    writeReceiptWithCaps({ sizing: "0".repeat(64) });
    await assert.rejects(
      () =>
        ensureReleaseProtocolAcceptance({
          venuesRoot,
          listenerSrcRoot: LISTENER_SRC_ROOT,
          acceptanceRoot,
          currentHead: head,
          runAcceptance: async () => {
            throw new Error("should not run full acceptance for sizing-only drift");
          },
          runCapabilityChecks: async () => {
            throw new Error("simulated sizing test failure");
          },
        }),
      /simulated sizing test failure/,
    );
    assert.throws(
      () =>
        assertProtocolAcceptanceLaunchReady({
          venuesRoot,
          receiptPath,
          currentHead: head,
          listenerSrcRoot: LISTENER_SRC_ROOT,
        }),
      /capability fingerprints stale.*sizing/,
      "failed capability check must leave receipt un-stamped and launch gate BLOCKED",
    );

    // 2. Passing targeted check executes ONLY Sizing capability verification (0 full family reruns),
    // stamps fresh capabilityFingerprints onto receipt, and passes readiness!
    let acceptanceCalls = 0;
    let capCalls = 0;
    let seenTargets: string[] = [];
    const res1 = await ensureReleaseProtocolAcceptance({
      venuesRoot,
      listenerSrcRoot: LISTENER_SRC_ROOT,
      acceptanceRoot,
      currentHead: head,
      runAcceptance: async () => {
        acceptanceCalls++;
      },
      runCapabilityChecks: async ({ recommendedTestTargets }) => {
        capCalls++;
        seenTargets = [...recommendedTestTargets];
      },
    });
    assert.equal(acceptanceCalls, 0, "sizing-only drift should NOT force full table/family rerun");
    assert.equal(capCalls, 1, "sizing-only drift MUST invoke targeted capability verification");
    assert.equal(res1.capabilityVerified, true);
    assert.equal(res1.readiness.passed, true);
    assert(
      seenTargets.includes("src/searcher/test/priority-fee-guard-and-parabolic-sizing.test.ts") &&
        seenTargets.includes("src/searcher/test/shared-batch-optimization.test.ts"),
      `unexpected sizing verification targets: ${seenTargets.join(", ")}`,
    );
    const stamped = readAcceptanceReceipt(receiptPath);
    assert(stamped?.capabilityFingerprints, "stamped receipt must persist capabilityFingerprints");
    assert.equal(stamped.capabilityFingerprints.capabilities.sizing, currentFp.capabilities.sizing);
    assert.deepEqual(stamped.capabilityVerification?.changedCapabilities, ["sizing"]);

    // 3. Second call with verified stamped receipt performs ZERO redundant reruns or capability checks!
    const res2 = await ensureReleaseProtocolAcceptance({
      venuesRoot,
      listenerSrcRoot: LISTENER_SRC_ROOT,
      acceptanceRoot,
      currentHead: head,
      runAcceptance: async () => {
        acceptanceCalls++;
      },
      runCapabilityChecks: async () => {
        capCalls++;
      },
    });
    assert.equal(acceptanceCalls, 0);
    assert.equal(capCalls, 1, "stamped verified receipt must not re-run capability checks needlessly");
    assert.equal(res2.reran, false);
    assert.equal(res2.capabilityVerified, false);
    assert.equal(res2.readiness.passed, true);

    // 4. Mutate `compiler` capability fingerprint (requiresFullFamilyReacceptance=true) ->
    // MUST invoke full acceptance AND reject if acceptance did NOT write a fresh verified proof!
    writeReceiptWithCaps({ compiler: "f".repeat(64) });
    let compilerNoopCalls = 0;
    await assert.rejects(
      () =>
        ensureReleaseProtocolAcceptance({
          venuesRoot,
          listenerSrcRoot: LISTENER_SRC_ROOT,
          acceptanceRoot,
          currentHead: head,
          runAcceptance: async () => {
            compilerNoopCalls++;
          },
          runCapabilityChecks: async () => {
            throw new Error("must fail before capability checks when formal acceptance wrote no proof");
          },
        }),
      /formal acceptance receipt missing valid proof.*compiler/i,
      "preflight must reject when formal acceptance callback does not issue compiler proof",
    );
    assert.equal(compilerNoopCalls, 1);
    assert.equal(
      readAcceptanceReceipt(receiptPath)?.capabilityFingerprints?.capabilities.compiler,
      "f".repeat(64),
      "preflight must never forge compiler stamp onto disk",
    );

    let compilerAcceptanceCalls = 0;
    let compilerCapCalls = 0;
    const res3 = await ensureReleaseProtocolAcceptance({
      venuesRoot,
      listenerSrcRoot: LISTENER_SRC_ROOT,
      acceptanceRoot,
      currentHead: head,
      runAcceptance: async () => {
        compilerAcceptanceCalls++;
        writeReceiptWithCaps({});
      },
      runCapabilityChecks: async () => {
        compilerCapCalls++;
      },
    });
    assert.equal(compilerAcceptanceCalls, 1, "compiler drift MUST trigger full acceptance rerun");
    assert.equal(compilerCapCalls, 1, "compiler drift MUST also run targeted parity tests");
    assert.equal(res3.reran, true);
    assert.equal(res3.capabilityVerified, true);
    assert.equal(res3.readiness.passed, true);

    // 5. Batch C: mergeVerifiedCapabilityFingerprints updates ONLY verified capabilities and NEVER
    // silently stamps over unverified drift (e.g. sizing drift remains detected if only acceptance ran)!
    const staleSizingPrior = {
      ...currentFp,
      capabilities: {
        ...currentFp.capabilities,
        pricing: "1".repeat(64),
        sizing: "2".repeat(64),
      },
    };
    const mergedAfterAcceptanceOnly = mergeVerifiedCapabilityFingerprints(
      staleSizingPrior,
      currentFp,
      ["compiler", "pricing", "touch"],
    );
    assert.equal(mergedAfterAcceptanceOnly.capabilities.pricing, currentFp.capabilities.pricing);
    assert.equal(mergedAfterAcceptanceOnly.capabilities.touch, currentFp.capabilities.touch);
    assert.equal(
      mergedAfterAcceptanceOnly.capabilities.sizing,
      "2".repeat(64),
      "unverified sizing drift MUST stay preserved rather than being falsely stamped",
    );
    const postMergeScope = classifyAcceptanceInvalidationScope(mergedAfterAcceptanceOnly, currentFp);
    assert.deepEqual(postMergeScope.changedCapabilities, ["sizing"]);

    // Confirm protocol-acceptance-test.ts natively wires mergeVerifiedCapabilityFingerprints on receipt write
    const acceptanceSrc = readFileSync(
      join(LISTENER_SRC_ROOT, "searcher/test/protocol-acceptance-test.ts"),
      "utf8",
    );
    assert(
      acceptanceSrc.includes("mergeVerifiedCapabilityFingerprints") &&
        acceptanceSrc.includes("capabilityFingerprints: mergedCapabilityFingerprints"),
      "protocol-acceptance-test.ts must natively stamp capabilityFingerprints onto acceptance receipts",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("D02: capability fingerprints cover sampler, Gate 3, Claim, SERVO & catalog, and verifyRequiredFoundationGateRun rejects missing files, zero tests, skips, or dropped groups", () => {
  // 1) Real workspace fingerprint coverage of every previously missed shared file
  const realFp = computeAcceptanceCapabilityFingerprints(LISTENER_SRC_ROOT);
  const mustTrack: ReadonlyArray<readonly [keyof typeof realFp.trackedFiles, string]> = [
    ["touch", "searcher/witness-replay/rule43-candidate-sampler.ts"],
    ["touch", "searcher/witness-replay/witness-selector.ts"],
    ["touch", "searcher/claim/claim-acceptance-gates.ts"],
    ["touch", "searcher/test/protocol-acceptance-test.ts"],
    ["compiler", "searcher/claim/claim-acceptance-gates.ts"],
    ["compiler", "searcher/claim/claim-exit-planner.ts"],
    ["compiler", "searcher/test/protocol-acceptance-test.ts"],
    ["pricing", "searcher/quoted-edge-funnel-gate.ts"],
    ["settlement", "searcher/execution/servo-channel.ts"],
    ["settlement", "searcher/execution/builder-bundle-channel.ts"],
    ["settlement", "searcher/execution/mev-blocker-channel.ts"],
    ["evidence", "searcher/orderflow/servo-source.ts"],
    ["evidence", "repo:scripts/orderflow-source-catalog.mjs"],
  ];
  for (const [cap, rel] of mustTrack) {
    assert.ok(
      realFp.trackedFiles[cap].includes(rel),
      `D02: capability "${cap}" must track ${rel}`,
    );
  }

  // 2) Isolated mutation of each newly tracked file triggers its exact capability invalidation
  const tmp = mkdtempSync(join(tmpdir(), "d02-cap-invalidation-"));
  try {
    const fakeListenerSrc = join(tmp, "listener", "src");
    const writeFile = (relFromRepo: string, content: string) => {
      const full = join(tmp, relFromRepo);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, "utf8");
    };
    writeFile("listener/src/searcher/witness-replay/rule43-candidate-sampler.ts", "export const s = 1;\n");
    writeFile("listener/src/searcher/claim/claim-acceptance-gates.ts", "export const c = 1;\n");
    writeFile("listener/src/searcher/execution/servo-channel.ts", "export const sc = 1;\n");
    writeFile("listener/src/searcher/orderflow/servo-source.ts", "export const ss = 1;\n");
    writeFile("scripts/orderflow-source-catalog.mjs", "export const cat = 1;\n");
    const fp0 = computeAcceptanceCapabilityFingerprints(fakeListenerSrc);

    writeFile("listener/src/searcher/witness-replay/rule43-candidate-sampler.ts", "export const s = 2;\n");
    const fp1 = computeAcceptanceCapabilityFingerprints(fakeListenerSrc);
    assert.deepEqual(classifyAcceptanceInvalidationScope(fp0, fp1).changedCapabilities, ["touch"]);

    writeFile("listener/src/searcher/execution/servo-channel.ts", "export const sc = 2;\n");
    const fp2 = computeAcceptanceCapabilityFingerprints(fakeListenerSrc);
    assert.deepEqual(classifyAcceptanceInvalidationScope(fp1, fp2).changedCapabilities, ["settlement"]);

    writeFile("scripts/orderflow-source-catalog.mjs", "export const cat = 2;\n");
    const fp3 = computeAcceptanceCapabilityFingerprints(fakeListenerSrc);
    assert.deepEqual(classifyAcceptanceInvalidationScope(fp2, fp3).changedCapabilities, ["evidence"]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // 3) verifyRequiredFoundationGateRun against real listener/package.json + synthetic disconnect scenarios
  const listenerDir = resolve(LISTENER_SRC_ROOT, "..");
  const pkg = JSON.parse(readFileSync(join(listenerDir, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  const realCmd = pkg.scripts?.["test:foundation-gates"] ?? "";

  const completePassingStdout = [
    "✔ B02 + T01 + T02 + T03 + T04: sampler isolation, tx-level log merge, and suppressed audit (12ms)",
    "✔ A01 + A03 + A04 + A05 + A06: strict proof ownership across 3 entrypoints (10ms)",
    "✔ A02: target completeness reconciliation (8ms)",
    "✔ S01 + S02 + S04: catalog single registration and credentials (9ms)",
    "✔ S03: SERVO & Builder shadow discovery (6ms)",
    "✔ R01 + R04 + R06: submission stage separation & Evidence parity (11ms)",
    "✔ R02 + R03 + R07: shared policy and ExecutionCore parity (14ms)",
    "✔ Gate 3: unified Ready7200 recovery (15ms)",
    "✔ C01 + C03: purpose-sealed compilation parity (12ms)",
    "✔ C02: Claim shared plan assembly (9ms)",
    "✔ D01: AST reachability & bypass counterexamples (13ms)",
    "✔ D02: capability coverage & runner audit (7ms)",
    "✔ INHERIT_QUOTE: unified compiler covers all 5 Credit families offline (100ms)",
    "✔ INHERIT_CLAIM: Claim extraction + Ready7200 + Acceptance fail closed (50ms)",
    "✔ INHERIT_REPLAY: createReplayDryRunBackrunChannel enforces minNetProfitWei (10ms)",
    "✔ INHERIT_CACHE: capability fingerprint + compilerFingerprint cache invalidation (20ms)",
    "✔ V3-1 + V3-2 + V3-3 + V3-4: startup filter, shared owners, strict touch, and listener boot (18ms)",
    "✔ ObservedOrderflowJournal encodes/decodes source=mev-share (code 4) and head extFlags (8ms)",
    "✔ blocks arriving during prewarm incrementally catch up before opening listeners (12ms)",
    "ℹ tests 19",
    "ℹ pass 19",
    "ℹ fail 0",
    "ℹ skipped 0",
    "ℹ cancelled 0",
  ].join("\n");

  const cleanCheck = verifyRequiredFoundationGateRun({
    foundationScriptCommand: realCmd,
    listenerDir,
    exitStatus: 0,
    stdout: completePassingStdout,
  });
  assert.equal(cleanCheck.ok, true, `D02 clean run must pass: ${cleanCheck.errors.join("; ")}`);

  // Disconnect A: remove one required test file from package.json command -> REJECTED
  const missingFileCmd = realCmd.replace(REQUIRED_FOUNDATION_GATE_TEST_FILES[0]!, "");
  const missingFileRes = verifyRequiredFoundationGateRun({
    foundationScriptCommand: missingFileCmd,
    listenerDir,
    exitStatus: 0,
    stdout: completePassingStdout,
  });
  assert.equal(missingFileRes.ok, false);
  assert.ok(missingFileRes.errors.some((e) => e.includes("missing required test file")));

  // Disconnect B: filtered-to-zero execution (exit 0 with tests 0) -> REJECTED
  const zeroRunRes = verifyRequiredFoundationGateRun({
    foundationScriptCommand: realCmd,
    listenerDir,
    exitStatus: 0,
    stdout: "ℹ tests 0\nℹ pass 0\nℹ fail 0\nℹ skipped 0\nℹ cancelled 0\n",
  });
  assert.equal(zeroRunRes.ok, false);
  assert.ok(zeroRunRes.errors.some((e) => e.includes("executed 0 tests")));

  // Disconnect C: skipping a required test -> REJECTED
  const skippedRes = verifyRequiredFoundationGateRun({
    foundationScriptCommand: realCmd,
    listenerDir,
    exitStatus: 0,
    stdout: completePassingStdout.replace("ℹ skipped 0", "ℹ skipped 1").replace("ℹ tests 16", "ℹ tests 17"),
  });
  assert.equal(skippedRes.ok, false);
  assert.ok(skippedRes.errors.some((e) => e.includes("skipped")));

  // Disconnect D: dropping a required group anchor (e.g. C02) even with exit 0 & pass === total -> REJECTED
  const droppedAnchorStdout = completePassingStdout
    .replace("✔ C02: Claim shared plan assembly (9ms)\n", "")
    .replace("ℹ tests 16", "ℹ tests 15")
    .replace("ℹ pass 16", "ℹ pass 15");
  const droppedAnchorRes = verifyRequiredFoundationGateRun({
    foundationScriptCommand: realCmd,
    listenerDir,
    exitStatus: 0,
    stdout: droppedAnchorStdout,
  });
  assert.equal(droppedAnchorRes.ok, false);
  assert.ok(
    droppedAnchorRes.errors.some((e) => e.includes("missing passing anchor test for required group C02")),
    `expected missing C02 anchor error, got: ${droppedAnchorRes.errors.join("; ")}`,
  );
  assert.ok(REQUIRED_FOUNDATION_GATE_ANCHORS.length >= 12);
});
