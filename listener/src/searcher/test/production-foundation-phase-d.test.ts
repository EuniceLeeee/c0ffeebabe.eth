import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ADDR } from "../../shared/constants/addresses.js";
import {
  classifyAcceptanceInvalidationScope,
  computeAcceptanceCapabilityFingerprints,
} from "../protocol-acceptance-guard-core.mjs";
import { executionBoundaryViolations } from "./execution-boundary.js";
import { createExecutionLegSessionHandle } from "../execution/execution-leg-session.js";
import { resolveExecutionLegOptimization } from "../execution/execution-leg-policy.js";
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
  ] as const) {
    assert.match(realFp.capabilities[cap], /^[a-f0-9]{64}$/, `${cap} digest must be 64-hex sha256`);
    assert(realFp.fileCounts[cap] >= 1, `${cap} must track >= 1 real production file`);
  }
  const noopReal = classifyAcceptanceInvalidationScope(realFp, realFpRepeat);
  assert.equal(noopReal.coldStart, false);
  assert.deepEqual(noopReal.changedCapabilities, []);
  assert.deepEqual(noopReal.invalidatedGates, []);
  assert.equal(noopReal.requiresFullFamilyReacceptance, false);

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
    writeRel("searcher/events.ts", "export const logV = 1;\n");
    writeRel("searcher/main.ts", "export const mainV = 1;\n");

    const base = computeAcceptanceCapabilityFingerprints(tmp);

    // Cold start invalidates all 7 capabilities.
    const cold = classifyAcceptanceInvalidationScope(null, base);
    assert.equal(cold.coldStart, true);
    assert.equal(cold.changedCapabilities.length, 7);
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

    // Touch-only edit invalidates gate4-touch only.
    writeRel("searcher/backrun/victim-touch.ts", "export const touchV = 2;\n");
    const afterTouch = computeAcceptanceCapabilityFingerprints(tmp);
    const touchScope = classifyAcceptanceInvalidationScope(afterLower, afterTouch);
    assert.deepEqual(touchScope.changedCapabilities, ["touch"]);
    assert.deepEqual(touchScope.invalidatedGates, ["gate4-touch"]);
    assert.equal(touchScope.requiresFullFamilyReacceptance, false);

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
