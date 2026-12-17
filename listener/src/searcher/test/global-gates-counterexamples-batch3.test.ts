import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  CENTRAL_ZERO_HARDCODE_TOUCH_ROOTS,
  centralTouchHardcodeViolations,
  executionBoundaryViolations,
  touchedDiskReadViolations,
  walkCentralTouchTransitiveViolations,
} from "./execution-boundary.js";
import {
  assertCompatibleBackrunOverrides,
  createLiveRuntimeEnvironment,
  createProductionModulesFromExecutionCore,
} from "../production-runtime.js";
import { createExecutionCore } from "../execution/execution-core.js";
import { resolveExecutionLegOptimization } from "../execution/execution-leg-policy.js";
import {
  assertProtocolAcceptanceLaunchReady,
  classifyAcceptanceInvalidationScope,
  computeAcceptanceCapabilityFingerprints,
  computeFamilySemanticDigest,
  readAcceptanceReceipt,
  writeAcceptanceReceiptAtomic,
} from "../protocol-acceptance-guard-core.mjs";
import { ensureReleaseProtocolAcceptance } from "../../../../scripts/ensure-release-protocol-acceptance.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const LISTENER_ROOT = resolve(__dirname, "../../..");
const LISTENER_SRC_ROOT = resolve(LISTENER_ROOT, "src");

test("Batch 3 Global Gates: all 7 intentional-break counterexamples + anti-laundering are blocked while ordinary tests stay at 0 gates", () => {
  // Counterexample 1: Live deletes State-Stream address write
  const ce1 = executionBoundaryViolations(
    "src/searcher/runtime/builder-state-stream-trigger.ts",
    `export async function startBuilderStateStreamTrigger() {
       backrunSigningState();
       journal.recordHeadObserved({});
     }`,
  );
  assert(
    ce1.some((v) => v.includes("recordStateStreamAddress")),
    `CE#1 must block missing State-Stream address write, got: ${ce1.join("; ")}`,
  );

  // Counterexample 2: Historical replay drops shared evidence query or re-introduces hand-rolled hint extraction
  const ce2a = executionBoundaryViolations(
    "src/searcher/live-dryrun-replay-cli.ts",
    `export async function main() {
       await createProductionRuntime({});
       collectAndValidateReplayOverrides();
       resolveRuntimeCodeRoot();
       negotiateReleaseCliArgs();
       buildValidatedReplayAnalysisReport({});
     }`,
  );
  assert(
    ce2a.some((v) => v.includes("evaluateReplayOrderflowEvidence")),
    `CE#2a must block replay CLI dropping evaluateReplayOrderflowEvidence, got: ${ce2a.join("; ")}`,
  );
  const ce2b = executionBoundaryViolations(
    "src/searcher/live-dryrun-replay-cli.ts",
    `export function extractStateStreamVisibilityHint(rec: any) { return rec.legs; }
     export async function main() {
       extractStateStreamVisibilityHint({});
       await createProductionRuntime({});
       collectAndValidateReplayOverrides();
       resolveRuntimeCodeRoot();
       negotiateReleaseCliArgs();
       evaluateReplayOrderflowEvidence({});
       buildValidatedReplayAnalysisReport({});
     }`,
  );
  assert(
    ce2b.some((v) => v.includes("extractStateStreamVisibilityHint")),
    `CE#2b must block hand-rolled extractStateStreamVisibilityHint in replay CLI, got: ${ce2b.join("; ")}`,
  );

  // Counterexample 3: Formal acceptance host bypasses settlement, ProductionRuntime, or Gate 3 liveOptimization
  const ce3a = executionBoundaryViolations(
    "src/searcher/test/protocol-acceptance-test.ts",
    `import { planExecutionPayment } from "../../shared/submission-fees.js";
     import { assembleLiveBlockScanRuntime } from "../runtime/live-blockscan-runtime.js";
     export async function run() {
       planExecutionPayment({});
       await assembleLiveBlockScanRuntime({});
       compileSqlTrialLegs({ definition: {}, edge: {} });
     }`,
  );
  assert(
    ce3a.some((v) => v.includes("planExecutionPayment")),
    `CE#3a must block low-level planExecutionPayment in protocol-acceptance-test.ts, got: ${ce3a.join("; ")}`,
  );
  assert(
    ce3a.some((v) => v.includes("assembleLiveBlockScanRuntime")),
    `CE#3a must block direct assembleLiveBlockScanRuntime in protocol-acceptance-test.ts, got: ${ce3a.join("; ")}`,
  );
  assert(
    ce3a.some((v) => v.includes("createProductionRuntime")),
    `CE#3a must require createProductionRuntime in protocol-acceptance-test.ts, got: ${ce3a.join("; ")}`,
  );
  assert(
    ce3a.some((v) => v.includes("compileSqlTrialLegs") && v.includes("liveOptimization")),
    `CE#3a must require liveOptimization on compileSqlTrialLegs in protocol-acceptance-test.ts, got: ${ce3a.join("; ")}`,
  );

  const ce3b = executionBoundaryViolations(
    "src/searcher/test/protocol-acceptance-cli.ts",
    `import { planExecutionPayment } from "../../shared/submission-fees.js";
     export function bad() { return planExecutionPayment({}); }`,
  );
  assert(
    ce3b.some((v) => v.includes("planExecutionPayment")),
    `CE#3b must block low-level planExecutionPayment in protocol-acceptance-cli.ts, got: ${ce3b.join("; ")}`,
  );

  // Anti-laundering: formal acceptance hosts MUST NOT import unguarded test/* helpers
  const ce3c = executionBoundaryViolations(
    "src/searcher/test/protocol-acceptance-test.ts",
    `import { sneakHelper } from "./unguarded-helper.js";
     export async function run() {
       createProductionRuntime({});
       resolveExecutionLegOptimization({});
       return sneakHelper();
     }`,
  );
  assert(
    ce3c.some((v) => v.includes("unguarded test helper")),
    `CE#3c must block formal acceptance host importing unguarded test/* helper, got: ${ce3c.join("; ")}`,
  );

  // Counterexample 4: Brand-new file in backrun/ bypasses shared SolverSearchSession
  const ce4 = executionBoundaryViolations(
    "src/searcher/backrun/brand-new-side-solver.ts",
    `import { coarseAmounts, searchSimAmounts } from "../simulator/sim-amount-search.js";
     export function run() { return [coarseAmounts, searchSimAmounts]; }`,
  );
  assert(
    ce4.some((v) => v.includes("coarseAmounts")) && ce4.some((v) => v.includes("searchSimAmounts")),
    `CE#4 must block any new backrun/ file bypassing SolverSearchSession, got: ${ce4.join("; ")}`,
  );

  // Counterexample 5 & 6: Central Touch / Oracle hardcodes (both direct AND via newly added transitive helper!)
  const ce5Direct = centralTouchHardcodeViolations(
    "src/searcher/sql-edge-live-producer.ts",
    `const badSel = "0x12345678"; const badIface = new Interface(["function getPrice(address) view returns (uint256)"]);`,
  );
  assert(
    ce5Direct.some((v) => v.includes("0x12345678")) && ce5Direct.some((v) => v.includes("getPrice")),
    `CE#5 must block 4-byte selector and protocol ABI hardcodes in central Touch, got: ${ce5Direct.join("; ")}`,
  );

  const ce6Direct = centralTouchHardcodeViolations(
    "src/searcher/sql-oracle-touch-dependencies.ts",
    `const HARDCODED_PROP_AMM = "0xda7afeed02000000000000000000000000000001";`,
  );
  assert(
    ce6Direct.some((v) => v.includes("0xda7afeed02000000000000000000000000000001")),
    `CE#6 must block hardcoded protocol address in Oracle resolver, got: ${ce6Direct.join("; ")}`,
  );

  // Transitive smuggling test in an isolated temp tree
  const tmpTree = mkdtempSync(join(tmpdir(), "touch-transitive-gate-"));
  try {
    mkdirSync(join(tmpTree, "src/searcher"), { recursive: true });
    writeFileSync(
      join(tmpTree, "src/searcher/sql-oracle-touch-dependencies.ts"),
      `import { secretOracleAddress } from "./sneaky-oracle-helper.js";\nexport const x = secretOracleAddress;\n`,
    );
    writeFileSync(
      join(tmpTree, "src/searcher/sneaky-oracle-helper.ts"),
      `export const secretOracleAddress = "0xda7afeed02000000000000000000000000000099";\n`,
    );
    const transitiveViolations = walkCentralTouchTransitiveViolations(tmpTree, [
      "src/searcher/sql-oracle-touch-dependencies.ts",
    ]);
    assert(
      transitiveViolations.some(
        (v) =>
          v.includes("sneaky-oracle-helper.ts") &&
          v.includes("0xda7afeed02000000000000000000000000000099"),
      ),
      `Transitive Touch gate must catch hardcoded address in imported helper, got: ${transitiveViolations.join("; ")}`,
    );
  } finally {
    rmSync(tmpTree, { recursive: true, force: true });
  }

  // Counterexample 7: Independent disk read of touched.json in guarded acceptance host or non-compiler helper
  const ce7a = touchedDiskReadViolations(
    "src/searcher/test/protocol-acceptance-test.ts",
    `const raw = readFileSync(join(dir, "touched.json"), "utf8");`,
  );
  assert(
    ce7a.some((v) => v.includes("touched-single-loader")),
    `CE#7a must block direct touched.json read in protocol-acceptance-test.ts, got: ${ce7a.join("; ")}`,
  );
  const ce7b = touchedDiskReadViolations(
    "src/searcher/witness-replay/custom-helper.ts",
    `const raw = readFileSync(join(dir, "touched.json"), "utf8");`,
  );
  assert(
    ce7b.some((v) => v.includes("touched-single-loader")),
    `CE#7b must block direct touched.json read in non-compiler helper, got: ${ce7b.join("; ")}`,
  );

  // Positive control: ordinary unit tests & debug scripts under src/searcher/test/ (even WITHOUT .test.ts!) stay at 0 gates!
  const ordinaryScript = `
    import { planExecutionPayment } from "../../shared/submission-fees.js";
    import { assembleLiveBlockScanRuntime } from "../runtime/live-blockscan-runtime.js";
    import { coarseAmounts } from "../simulator/sim-amount-search.js";
    const raw = readFileSync(join(dir, "touched.json"), "utf8");
    export const ok = [planExecutionPayment, assembleLiveBlockScanRuntime, coarseAmounts, raw];
  `;
  assert.deepEqual(
    executionBoundaryViolations("src/searcher/test/my-ordinary-debug-helper.ts", ordinaryScript),
    [],
    "ordinary scripts under src/searcher/test/ MUST remain 100% exempt (0 gates)",
  );
  assert.deepEqual(
    touchedDiskReadViolations("src/searcher/test/my-ordinary-debug-helper.ts", ordinaryScript),
    [],
    "ordinary scripts under src/searcher/test/ MUST remain 100% exempt from touched disk-read gate",
  );

  // Real repository files pass all global gates with 0 violations!
  for (const rel of [
    "src/searcher/main.ts",
    "src/searcher/production-runtime.ts",
    "src/searcher/live-dryrun-replay-cli.ts",
    "src/searcher/test/protocol-acceptance-test.ts",
    "src/searcher/test/protocol-acceptance-cli.ts",
    "src/searcher/runtime/builder-state-stream-trigger.ts",
    "src/searcher/runtime/public-mempool-backrun-trigger.ts",
    "src/searcher/runtime/mev-blocker-backrun-trigger.ts",
    "src/searcher/runtime/backrun-victim-runtime.ts",
    "src/searcher/backrun/victim-evaluator.ts",
  ]) {
    const src = readFileSync(resolve(LISTENER_ROOT, rel), "utf8");
    assert.deepEqual(
      executionBoundaryViolations(rel, src),
      [],
      `real repo file ${rel} must have 0 executionBoundaryViolations`,
    );
    assert.deepEqual(
      touchedDiskReadViolations(rel, src),
      [],
      `real repo file ${rel} must have 0 touchedDiskReadViolations`,
    );
  }
  assert.deepEqual(
    walkCentralTouchTransitiveViolations(LISTENER_ROOT, CENTRAL_ZERO_HARDCODE_TOUCH_ROOTS),
    [],
    "real repo transitive central Touch/Oracle dependency graph must have 0 hardcode violations",
  );
});

test("Batch 3 D1: single ExecutionCore binding + ensureBackrunRuntime config-conflict fail-closed + Gate 3 execution-flow optimization parity", () => {
  const executor = "0x1111111111111111111111111111111111111111";
  const owner = "0x2222222222222222222222222222222222222222";
  const env = createLiveRuntimeEnvironment({
    env: { SEARCHER_DRY_RUN: "1" },
    dryRun: true,
    rpcUrl: "http://127.0.0.1:8545",
    executor,
    owner,
    executorCode: "0x6000",
    codeRoot: resolve(LISTENER_ROOT, ".."),
  });
  const sharedCore = createExecutionCore({
    env: env.env as NodeJS.ProcessEnv,
    dryRun: true,
    rpcUrl: env.rpcUrl,
    executor,
    owner,
    executorCode: env.executorCode,
  });
  const modules = createProductionModulesFromExecutionCore(sharedCore, env);
  assert.equal(
    modules.executionCore,
    sharedCore,
    "createProductionModulesFromExecutionCore must reuse the exact same ExecutionCore instance (zero duplicate cores)",
  );
  assert.equal(
    modules.solver.openSolverSearchSession,
    sharedCore.openSolverSearchSession,
    "modules.solver must expose ExecutionCore.openSolverSearchSession directly",
  );

  // ensureBackrunRuntime config-conflict validation
  const baseOpts = {
    runtime: {} as never,
    provider: {} as never,
    rpcUrl: "http://127.0.0.1:8545",
    executorAddress: executor,
    ownerAddress: owner,
    dryRun: true,
    minNetProfitWei: 1_000_000_000_000n,
    evalBudgetMs: 450,
  };
  assert.doesNotThrow(() =>
    assertCompatibleBackrunOverrides(baseOpts, {
      executorAddress: executor.toUpperCase(),
      minNetProfitWei: 1_000_000_000_000n,
    }),
  );
  assert.throws(
    () => assertCompatibleBackrunOverrides(baseOpts, { minNetProfitWei: 2_000_000_000_000n }),
    /config conflict on minNetProfitWei/,
  );
  assert.throws(
    () => assertCompatibleBackrunOverrides(baseOpts, { dryRun: false }),
    /config conflict on dryRun/,
  );
  assert.throws(
    () => assertCompatibleBackrunOverrides(baseOpts, { evalBudgetMs: 280 }),
    /config conflict on evalBudgetMs/,
  );
  assert.throws(
    () =>
      assertCompatibleBackrunOverrides(baseOpts, {
        collector: {
          recordBlockRevert() {},
          isKnownBlockRevert: () => false,
          getPendingSenderTx: () => undefined,
        },
      }),
    /config conflict on collector/,
  );

  // Gate 3 vs Live optimization parity (and strict separation from Gate 2 quote-probe)
  const liveOpt = modules.compiler.resolveLegOptimization({ purpose: "execution-flow", isCredit: false });
  const gate3Opt = resolveExecutionLegOptimization({ purpose: "execution-flow", isCredit: false });
  const gate2Opt = resolveExecutionLegOptimization({ purpose: "quote-probe", isCredit: false });
  assert.deepEqual(gate3Opt, liveOpt, "Gate 3 formal execution optimization must match Live ExecutionCore identically");
  assert.equal(gate3Opt?.persistentEnsureAllowance, true);
  assert.equal(gate3Opt?.elideEnclosingFlowBoundaryChecks, true);
  assert.equal(gate2Opt?.persistentEnsureAllowance ?? false, false);
  assert.equal(gate2Opt?.elideEnclosingFlowBoundaryChecks ?? false, false);
});

test("Batch 3 D3: expanded capability fingerprints + touch requires full Gate 4 re-acceptance + strict launch/packaging closure", async () => {
  const realFp = computeAcceptanceCapabilityFingerprints(LISTENER_SRC_ROOT);
  // Assert all critical newly tracked production files are included
  assert(realFp.trackedFiles.compiler.includes("searcher/production-runtime.ts"));
  assert(realFp.trackedFiles.compiler.includes("searcher/runtime/runtime-environment.ts"));
  assert(realFp.trackedFiles.compiler.includes("searcher/execution/execution-core.ts"));
  assert(realFp.trackedFiles.settlement.includes("searcher/execution/backrun-targets.ts"));
  assert(realFp.trackedFiles.settlement.includes("searcher/claim/claim-candidate-source.ts"));
  assert(realFp.trackedFiles.pricing.includes("searcher/sql-live-intake.ts"));
  assert(realFp.trackedFiles.pricing.includes("searcher/runtime/sql-ready-builder.ts"));
  assert(realFp.trackedFiles.pricing.includes("searcher/runtime/live-blockscan-runtime.ts"));
  assert(realFp.trackedFiles.touch.includes("searcher/build-declarative-production.ts"));
  assert(realFp.trackedFiles.touch.includes("searcher/build-selector-execution-source.ts"));
  assert(realFp.trackedFiles.evidence.includes("searcher/competitor-triage.ts"));
  assert(realFp.trackedFiles.evidence.includes("searcher/orderflow/orderflow-evidence.ts"));

  // Touch capability drift MUST require full re-acceptance (Gate 4 + Rule 4.3), NEVER unit-test-only stamping
  const staleTouchFp = {
    ...realFp,
    capabilities: { ...realFp.capabilities, touch: "0".repeat(64) },
  };
  const touchDiff = classifyAcceptanceInvalidationScope(staleTouchFp, realFp);
  assert.deepEqual(touchDiff.changedCapabilities, ["touch"]);
  assert.equal(
    touchDiff.requiresFullFamilyReacceptance,
    true,
    "touch capability drift must require full Gate 4 re-acceptance",
  );

  // Strict launch readiness rejects missing capabilityFingerprints when requireCapabilityFingerprints=true
  const tmp = mkdtempSync(join(tmpdir(), "batch3-d3-closure-"));
  try {
    const venuesRoot = join(tmp, "venues");
    const familyDir = join(venuesRoot, "selector-cafebabe-family");
    mkdirSync(join(familyDir, "programs"), { recursive: true });
    writeFileSync(
      join(familyDir, "selector-cafebabe.json"),
      JSON.stringify({
        selector: "0xcafebabe",
        domain: "swap",
        activation: { enabled: true, envKey: "SEARCHER_FAMILY_SELECTOR_CAFEBABE_ENABLED" },
      }),
    );
    writeFileSync(join(familyDir, "edge-discovery.json"), JSON.stringify({ version: 1 }));
    writeFileSync(join(familyDir, "programs", "swap.program.json"), JSON.stringify({ id: "swap-v1" }));
    const semanticDigest = computeFamilySemanticDigest(familyDir);
    const acceptanceRoot = join(tmp, "acceptance");
    const receiptPath = join(acceptanceRoot, "protocol-acceptance-receipt.json");
    const head = 26_650_000;

    writeAcceptanceReceiptAtomic(receiptPath, {
      schemaVersion: 1,
      tableAnchorBlock: head - 5,
      tableAnchorBlockHash: `0x${"cd".repeat(32)}`,
      tableUpdatedAtMs: Date.now(),
      refreshIntervalBlocks: 14400,
      families: {
        "0xcafebabe": {
          selector: "0xcafebabe",
          semanticDigest,
          status: "PASS",
          verifiedAtMs: Date.now(),
          anchorBlock: head - 5,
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

    assert.throws(
      () =>
        assertProtocolAcceptanceLaunchReady({
          venuesRoot,
          receiptPath,
          currentHead: head,
          listenerSrcRoot: LISTENER_SRC_ROOT,
          requireCapabilityFingerprints: true,
        }),
      /missing capabilityFingerprints/,
      "strict launch readiness must block receipt missing capabilityFingerprints",
    );

    // Mutate touch fingerprint -> ensureReleaseProtocolAcceptance MUST trigger runAcceptance!
    writeAcceptanceReceiptAtomic(receiptPath, {
      ...readAcceptanceReceipt(receiptPath),
      capabilityFingerprints: staleTouchFp,
    });
    let acceptanceRan = 0;
    let capChecksRan = 0;
    const ensured = await ensureReleaseProtocolAcceptance({
      venuesRoot,
      listenerSrcRoot: LISTENER_SRC_ROOT,
      acceptanceRoot,
      currentHead: head,
      requireCapabilityFingerprints: true,
      runAcceptance: async () => {
        acceptanceRan++;
      },
      runCapabilityChecks: async () => {
        capChecksRan++;
      },
    });
    assert.equal(acceptanceRan, 1, "touch drift must trigger full runAcceptance");
    assert.equal(capChecksRan, 1, "touch drift must also execute targeted verification checks");
    assert.equal(ensured.reran, true);
    assert.equal(ensured.readiness.passed, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
