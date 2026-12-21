import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { runRule43CausalPrecisionGate } from "../rule4-causal-precision-replay.js";
import { runClaimRule43CausalPrecisionGate } from "../claim/claim-rule4-causal-replay.js";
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
import {
  PRODUCTION_RELEASE_ARTIFACT_SPECS,
  listReleaseStagingSpecs,
  resolveReadyCompanionArtifacts,
  resolveSealedPackageFamilyActivation,
} from "../production-startup-package.mjs";
import {
  LIVE_RUN_READY_ALLOWLIST,
  stageLiveRunReadyInput,
} from "../live-run-victim-selector.js";
import {
  evaluateReplayOrderflowEvidence,
  loadReadyTouchBindingsWithContract,
} from "../orderflow/orderflow-evidence.js";
import {
  appendOrderflowBlockIntegritySeals,
  indexOrderflowWindowRecords,
} from "../orderflow/observed-orderflow-journal.js";
import {
  mergeRule43IntoAuditReport,
  writeTouchBindingsTableAtomic,
} from "../parquet-edge-touch-bindings.js";
import { mergeClaimRule43IntoAuditResult } from "../claim/claim-touch-bindings.js";
import { createExecutionCore } from "../execution/execution-core.js";
import { resolveExecutionLegOptimization } from "../execution/execution-leg-policy.js";
import {
  ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS,
  assertProtocolAcceptanceLaunchReady,
  classifyAcceptanceInvalidationScope,
  computeAcceptanceCapabilityFingerprints,
  computeFamilySemanticDigest,
  evaluateAcceptanceReleaseAdmission,
  mergeVerifiedCapabilityFingerprints,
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
    ce3a.some((v) => v.includes("compileSqlTrialLegs") && v.includes("acceptance-program-verify")),
    `CE#3a must require purpose: "acceptance-program-verify" on compileSqlTrialLegs in protocol-acceptance-test.ts, got: ${ce3a.join("; ")}`,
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

    // Mutate touch fingerprint -> ensureReleaseProtocolAcceptance MUST trigger runAcceptance
    // AND reject if formal acceptance did NOT actually write fresh touch proof (A01)!
    writeAcceptanceReceiptAtomic(receiptPath, {
      ...readAcceptanceReceipt(receiptPath)!,
      capabilityFingerprints: staleTouchFp,
    });
    let noopCalls = 0;
    await assert.rejects(
      () =>
        ensureReleaseProtocolAcceptance({
          venuesRoot,
          listenerSrcRoot: LISTENER_SRC_ROOT,
          acceptanceRoot,
          currentHead: head,
          requireCapabilityFingerprints: true,
          runAcceptance: async () => {
            noopCalls++;
          },
          runCapabilityChecks: async () => {
            throw new Error("must not run capability checks after missing formal touch proof");
          },
        }),
      /formal acceptance receipt missing valid proof.*touch/i,
      "A01: no-op acceptance callback MUST NOT pass or forge touch stamp",
    );
    assert.equal(noopCalls, 1);
    assert.equal(
      readAcceptanceReceipt(receiptPath)?.capabilityFingerprints?.capabilities.touch,
      "0".repeat(64),
      "A01: no-op acceptance callback MUST leave stale touch fingerprint untouched on disk",
    );

    // Partial callback writing only compiler + pricing (still missing touch) MUST also reject!
    let partialCalls = 0;
    await assert.rejects(
      () =>
        ensureReleaseProtocolAcceptance({
          venuesRoot,
          listenerSrcRoot: LISTENER_SRC_ROOT,
          acceptanceRoot,
          currentHead: head,
          requireCapabilityFingerprints: true,
          runAcceptance: async () => {
            partialCalls++;
            writeAcceptanceReceiptAtomic(receiptPath, {
              ...readAcceptanceReceipt(receiptPath)!,
              capabilityFingerprints: mergeVerifiedCapabilityFingerprints(
                null,
                realFp,
                Object.keys(realFp.capabilities).filter((k) => k !== "touch"),
              ),
            });
          },
          runCapabilityChecks: async () => ({ passed: true }),
        }),
      /formal acceptance receipt missing valid proof.*touch/i,
      "A01: partial callback omitting touch proof MUST be rejected",
    );
    assert.equal(partialCalls, 1);
    assert.equal(
      readAcceptanceReceipt(receiptPath)?.capabilityFingerprints?.capabilities.touch,
      undefined,
      "A01: partial callback MUST NOT receive a forged touch stamp on disk",
    );

    // Valid control: formal acceptance writes fresh receipt with valid compiler/pricing/touch proof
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
        writeAcceptanceReceiptAtomic(receiptPath, {
          ...readAcceptanceReceipt(receiptPath)!,
          capabilityFingerprints: realFp,
        });
      },
      runCapabilityChecks: async () => {
        capChecksRan++;
      },
    });
    assert.equal(acceptanceRan, 1, "touch drift must trigger full runAcceptance");
    assert.equal(capChecksRan, 1, "touch drift must also execute targeted verification checks");
    assert.equal(ensured.reran, true);
    assert.equal(ensured.readiness.passed, true);
    assert.equal(
      readAcceptanceReceipt(receiptPath)?.capabilityFingerprints?.capabilities.touch,
      realFp.capabilities.touch,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Shared Release/Ready artifact contract: --live-run stages v2 edge-touch-bindings (incl. legacy cache upgrade), verifies stateDiff end-to-end, and never silently degrades missing/v1 tables to NOT_SEEN", () => {
  const repoRoot = resolve(LISTENER_ROOT, "..");
  // 1) Contract parity across production-startup-package, live-run allowlist, packager, and readonly snapshot exporter
  const stagingSpecs = listReleaseStagingSpecs();
  const stagedNames = stagingSpecs.map((s) => s.stagedName);
  assert.deepEqual(LIVE_RUN_READY_ALLOWLIST, stagedNames);
  assert(stagedNames.includes("edge-touch-bindings.ndjson.gz"));
  assert(stagedNames.includes("claim-touch-bindings.ndjson.gz"));
  assert(stagedNames.includes("claim-bindings.json"));
  assert(stagedNames.includes("protocol-acceptance-receipt.json"));

  const exporterSrc = readFileSync(join(repoRoot, "scripts/export-live-readonly-snapshot.mjs"), "utf8");
  const packagerSrc = readFileSync(join(repoRoot, "scripts/package-manual-live-release.mjs"), "utf8");
  assert(packagerSrc.includes("PRODUCTION_RELEASE_ARTIFACT_SPECS"), "packager must consume shared artifact contract");
  for (const comp of PRODUCTION_RELEASE_ARTIFACT_SPECS.companionArtifacts) {
    assert(
      exporterSrc.includes(comp.readyFileName),
      `export-live-readonly-snapshot.mjs must cover companion artifact ${comp.readyFileName}`,
    );
  }

  // 2) Build realistic sealed release with v2 edge-touch-bindings ("oracle" tag on feeder 0xda7afeed...)
  const tmp = mkdtempSync(join(tmpdir(), "shared-release-artifact-contract-"));
  try {
    const releaseDir = join(tmp, "release-v2");
    const runtimeInputDir = join(releaseDir, "runtime-input");
    const touchDir = join(releaseDir, "acceptance/tables/touch-bindings");
    mkdirSync(runtimeInputDir, { recursive: true });
    mkdirSync(touchDir, { recursive: true });

    const edgeSha256 = "a".repeat(64);
    const poolAddr = "0x4367985a000000000000000000000000000000aa";
    const oracleFeeder = "0xda7afeed00000000000000000000000000000001";
    const edgeId = "propamm-edge-1";
    const propAmmSel = "0x9908fc8b";

    writeFileSync(
      join(runtimeInputDir, "sql-live-input.json"),
      JSON.stringify({
        format: "sql-live-input/v2",
        swaps: { fromBlock: 26_630_000, toBlock: 26_637_199, rows: 1, edgeSha256 },
      }),
    );
    writeFileSync(join(runtimeInputDir, "fixed-edge-manifest.json"), JSON.stringify({ edgeSha256 }));
    writeFileSync(join(runtimeInputDir, "candidate-instances.ndjson.gz"), gzipSync(Buffer.from("{}\n")));
    writeFileSync(join(runtimeInputDir, "funding.json"), JSON.stringify({ assets: [] }));

    const touchBindingsFile = join(touchDir, "edge-touch-bindings.ndjson.gz");
    const sealedTouch = writeTouchBindingsTableAtomic({
      filePath: touchBindingsFile,
      fromBlock: 26_630_000,
      toBlock: 26_637_199,
      sourceEdgesSha256: edgeSha256,
      edges: [
        {
          candidateInstanceKey: edgeId,
          selector: propAmmSel,
          poolAddress: poolAddr,
          tokenIn: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
          tokenOut: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
          chainId: 1,
        } as never,
      ],
      touchesByEdgeKey: new Map([
        [
          edgeId,
          [
            {
              poolAddress: oracleFeeder,
              activity: { on: ["oracle", "call-target", "log-emitter"] },
            },
          ],
        ],
      ]),
      resourceKeysByEdgeKey: new Map(),
    });
    const receiptPath = join(releaseDir, "acceptance/protocol-acceptance-receipt.json");
    writeFileSync(
      receiptPath,
      JSON.stringify({
        schemaVersion: 1,
        tableAnchorBlock: 26_637_199,
        tableAnchorBlockHash: `0x${"11".repeat(32)}`,
        touchBindings: {
          path: "tables/touch-bindings/edge-touch-bindings.ndjson.gz",
          sha256: sealedTouch.sha256,
        },
        families: {},
      }),
    );

    const streamReleaseFromDisk = (relDir: string, specs: readonly { stagedName: string; releaseRelPath: string }[]) => {
      const m = new Map<string, Buffer>();
      for (const s of specs) {
        const p = join(relDir, s.releaseRelPath);
        if (existsSync(p)) m.set(s.stagedName, readFileSync(p));
      }
      return m;
    };

    const windowIndex = indexOrderflowWindowRecords(
      appendOrderflowBlockIntegritySeals([
        {
          kind: "head_observed",
          headBlock: 26_634_660,
          seenAtMs: 1_765_000_000_000,
          hash: `0x${"22".repeat(32)}`,
          flagsMask: 0x10,
          flags: {
            mevBlockerConnected: false,
            publicMempoolConnected: false,
            publicMempoolSpan2: false,
            mevBlockerSpan2: false,
            stateStreamBomboraConnected: true,
            stateStreamTitanEuConnected: false,
            stateStreamOtherConnected: false,
          },
        },
        {
          kind: "state_stream_address_observed",
          stream: "bombora",
          role: "stateDiff",
          headBlock: 26_634_660,
          targetBlock: 26_634_661,
          seenAtMs: 1_765_000_000_500,
          address: oracleFeeder,
        },
        {
          kind: "head_observed",
          headBlock: 26_634_661,
          seenAtMs: 1_765_000_012_000,
          hash: `0x${"33".repeat(32)}`,
          flagsMask: 0x10,
          flags: {
            mevBlockerConnected: false,
            publicMempoolConnected: false,
            publicMempoolSpan2: false,
            mevBlockerSpan2: false,
            stateStreamBomboraConnected: true,
            stateStreamTitanEuConnected: false,
            stateStreamOtherConnected: false,
          },
        },
      ]),
    );
    const triageRecord = {
      strategyKind: "BACKRUN" as const,
      blockNumber: 26_634_661,
      replayTargetBlock: 26_634_661,
      victimTxHash: `0x${"44".repeat(32)}`,
      victimTxTo: oracleFeeder,
      legs: [{ pool: poolAddr, selector: propAmmSel }],
      coverage: { legs: [{ pool: poolAddr, selector: propAmmSel, matchedEdgeIds: [edgeId] }] },
    };

    // 2a) Direct-read fast path resolves companion v2 touch table in <releaseDir>/acceptance/tables/touch-bindings/
    const stageRoot = join(tmp, "staged-direct");
    const directStaged = stageLiveRunReadyInput({
      runInfo: { releaseDir, runtimeInputDir, runtimeInputEdgeSha256: edgeSha256 },
      stageRootDir: stageRoot,
    });
    assert(directStaged !== null);
    assert.equal(directStaged.touchBindingsExpectedButMissing, false);
    assert.equal(directStaged.edgeTouchBindingsPath, touchBindingsFile);
    const directLoaded = loadReadyTouchBindingsWithContract({
      readyDir: directStaged.readyDir,
      releaseDir: directStaged.releaseDir,
      acceptanceDir: directStaged.acceptanceDir,
      inputPath: directStaged.inputPath,
      strictProduction: true,
    });
    assert(directLoaded.table !== null && directLoaded.unavailableReason === null);
    const directEv = evaluateReplayOrderflowEvidence({
      triageRecord,
      windowIndex,
      touchBindings: directLoaded.table,
      touchBindingsUnavailableReason: directLoaded.unavailableReason,
    });
    assert.equal(directEv?.status, "SEEN_STATE_STREAM");
    assert.equal(directEv?.stateStreamStatus, "SEEN_STATE_STREAM");
    assert.equal(directEv?.stateStreamMatch?.role, "stateDiff");
    assert.equal(directEv?.stateStreamMatch?.address, oracleFeeder);

    // 2b) Legacy pre-fix rel-<sha> cache dir missing edge-touch-bindings.ndjson.gz is automatically upgraded!
    const sudoStageRoot = join(tmp, "staged-sudo");
    const legacyCacheDir = join(sudoStageRoot, `rel-${edgeSha256.slice(0, 16)}`);
    mkdirSync(legacyCacheDir, { recursive: true });
    for (const f of ["sql-live-input.json", "fixed-edge-manifest.json", "candidate-instances.ndjson.gz", "funding.json"]) {
      writeFileSync(join(legacyCacheDir, f), readFileSync(join(runtimeInputDir, f)));
    }
    let streamCalls = 0;
    const upgraded = stageLiveRunReadyInput({
      runInfo: { releaseDir, runtimeInputDir, runtimeInputEdgeSha256: edgeSha256 },
      stageRootDir: sudoStageRoot,
      streamFromRelease: (relDir, specs) => {
        streamCalls++;
        return streamReleaseFromDisk(relDir, specs);
      },
    });
    assert(upgraded !== null);
    assert.equal(streamCalls, 1, "legacy cache dir missing v2 manifest must backfill companion artifacts once");
    assert.equal(upgraded.readyDir, legacyCacheDir);
    assert.equal(existsSync(join(legacyCacheDir, "edge-touch-bindings.ndjson.gz")), true);
    assert.equal(existsSync(join(legacyCacheDir, "protocol-acceptance-receipt.json")), true);

    // Repeat call reuses upgraded cache with 0 re-streaming
    const reused = stageLiveRunReadyInput({
      runInfo: { releaseDir, runtimeInputDir, runtimeInputEdgeSha256: edgeSha256 },
      stageRootDir: sudoStageRoot,
      streamFromRelease: (relDir, specs) => {
        streamCalls++;
        return streamReleaseFromDisk(relDir, specs);
      },
    });
    assert(reused !== null && reused.reusedCache === true);
    assert.equal(streamCalls, 1, "upgraded v2 cache must be reused with zero extra streaming");

    const stagedLoaded = loadReadyTouchBindingsWithContract({
      readyDir: upgraded.readyDir,
      inputPath: upgraded.inputPath,
      strictProduction: true,
    });
    assert(stagedLoaded.table !== null);
    const stagedEv = evaluateReplayOrderflowEvidence({
      triageRecord,
      windowIndex,
      touchBindings: stagedLoaded.table,
      touchBindingsUnavailableReason: stagedLoaded.unavailableReason,
    });
    assert.equal(stagedEv?.status, "SEEN_STATE_STREAM");

    // 2c) Corrupt streamed touch-bindings SHA fails closed against release receipt
    assert.throws(
      () =>
        stageLiveRunReadyInput({
          runInfo: { releaseDir, runtimeInputDir, runtimeInputEdgeSha256: edgeSha256 },
          stageRootDir: join(tmp, "staged-corrupt"),
          streamFromRelease: (relDir, specs) => {
            const m = streamReleaseFromDisk(relDir, specs);
            m.set("edge-touch-bindings.ndjson.gz", Buffer.from("corrupted-bytes"));
            return m;
          },
        }),
      /SHA-256 mismatch against release acceptance receipt/,
    );

    // 3a) Missing touch-bindings when receipt declares it -> throws in production, marks EVIDENCE_INCOMPLETE in diagnostic (NEVER silent NOT_SEEN!)
    const missingDir = join(tmp, "missing-tb-ready");
    mkdirSync(missingDir, { recursive: true });
    writeFileSync(join(missingDir, "sql-live-input.json"), readFileSync(join(runtimeInputDir, "sql-live-input.json")));
    writeFileSync(join(missingDir, "protocol-acceptance-receipt.json"), readFileSync(receiptPath));
    const missingArtifacts = resolveReadyCompanionArtifacts({ readyDir: missingDir });
    assert.equal(missingArtifacts.touchBindingsExpectedButMissing, true);
    assert.throws(
      () =>
        loadReadyTouchBindingsWithContract({
          readyDir: missingDir,
          inputPath: join(missingDir, "sql-live-input.json"),
          strictProduction: true,
        }),
      /declares edge-touch-bindings\.ndjson\.gz/,
    );
    const diagMissing = loadReadyTouchBindingsWithContract({
      readyDir: missingDir,
      inputPath: join(missingDir, "sql-live-input.json"),
      strictProduction: false,
    });
    assert.equal(diagMissing.table, null);
    assert(diagMissing.unavailableReason && diagMissing.unavailableReason.includes("edge-touch-bindings.ndjson.gz"));
    const evMissing = evaluateReplayOrderflowEvidence({
      triageRecord,
      windowIndex,
      touchBindings: diagMissing.table,
      touchBindingsUnavailableReason: diagMissing.unavailableReason,
    });
    assert.equal(evMissing?.evidenceIncomplete, true);
    assert.equal(evMissing?.evidenceGapReason, "touch_bindings_unavailable");
    assert.equal(evMissing?.stateStreamStatus, "STATE_STREAM_EVIDENCE_INCOMPLETE");
    assert.notEqual(evMissing?.status, "STATE_STREAM_ADDRESS_NOT_SEEN");

    // 3b) Legacy v1 touch-bindings on disk -> throws in production, marks EVIDENCE_INCOMPLETE in diagnostic
    const v1Dir = join(tmp, "v1-tb-ready");
    mkdirSync(v1Dir, { recursive: true });
    writeFileSync(join(v1Dir, "sql-live-input.json"), readFileSync(join(runtimeInputDir, "sql-live-input.json")));
    const v1Bytes = gzipSync(
      Buffer.from(
        JSON.stringify({
          format: "parquet-edge-touch-bindings/v1",
          schemaVersion: 1,
          sourceEdgesSha256: edgeSha256,
          rowCount: 0,
        }) + "\n",
      ),
    );
    const v1Sha = createHash("sha256").update(v1Bytes).digest("hex");
    writeFileSync(join(v1Dir, "edge-touch-bindings.ndjson.gz"), v1Bytes);
    writeFileSync(
      join(v1Dir, "protocol-acceptance-receipt.json"),
      JSON.stringify({
        schemaVersion: 1,
        tableAnchorBlock: 26_637_199,
        tableAnchorBlockHash: `0x${"11".repeat(32)}`,
        touchBindings: { path: "tables/touch-bindings/edge-touch-bindings.ndjson.gz", sha256: v1Sha },
        families: {},
      }),
    );
    assert.throws(
      () =>
        loadReadyTouchBindingsWithContract({
          readyDir: v1Dir,
          inputPath: join(v1Dir, "sql-live-input.json"),
          strictProduction: true,
        }),
      /v1 tables are rejected/,
    );
    const diagV1 = loadReadyTouchBindingsWithContract({
      readyDir: v1Dir,
      inputPath: join(v1Dir, "sql-live-input.json"),
      strictProduction: false,
    });
    assert.equal(diagV1.table, null);
    assert(diagV1.unavailableReason?.includes("v1 tables are rejected"));
    const evV1 = evaluateReplayOrderflowEvidence({
      triageRecord,
      windowIndex,
      touchBindings: diagV1.table,
      touchBindingsUnavailableReason: diagV1.unavailableReason,
    });
    assert.equal(evV1?.evidenceIncomplete, true);
    assert.equal(evV1?.evidenceGapReason, "touch_bindings_unavailable");
    assert.equal(evV1?.stateStreamStatus, "STATE_STREAM_EVIDENCE_INCOMPLETE");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("A02: Rule 4.3 per-key target reconciliation rejects empty, partial, duplicate, wrong-key, and cross-family missing sets while passing exact unique & true zero-target sets", () => {
  const selA = "0xcafebabe";
  const selB = "0xdeadbeef";
  const c1 = "0x0000000000000000000000000000000000000001";
  const c2 = "0x0000000000000000000000000000000000000002";
  const cWrong = "0x0000000000000000000000000000000000000099";

  const makeAudit = (sels: readonly string[]) => ({
    passed: true,
    globalSingletonViolations: [],
    failureReasons: [],
    familyResults: new Map(
      sels.map((s) => [
        s,
        {
          selector: s,
          passed: true,
          failureReasons: [],
          failedProgramKeys: new Map(),
          auditedEdges: 4,
        },
      ]),
    ),
  });
  const mkOutcome = (selector: string, contractAddress: string) => ({
    selector,
    contractAddress,
    totalPhysicalPools: 3,
    evaluatedPools: 2,
    changedPools: 2,
    totalTargets: 3,
    evaluatedTargets: 2,
    changedTargets: 2,
    changeRatio: 1,
    sampledTxCount: 1,
    bestTxHash: `0x${"1".repeat(64)}`,
    status: "PASS" as const,
    passed: true,
  });

  // Both ordinary and Claim merge entrypoints must enforce identical reconciliation semantics
  const expectedTwo = {
    expectedTargets: [
      { contractAddress: c1, selector: selA },
      { contractAddress: c2, selector: selA },
    ],
  };
  for (const [label, mergeFn] of [
    ["ordinary", mergeRule43IntoAuditReport],
    ["claim", mergeClaimRule43IntoAuditResult],
  ] as const) {
    // 1. Empty -> FAIL
    assert.equal(mergeFn(makeAudit([selA]) as never, [], expectedTwo).passed, false, `${label}: empty must fail`);
    // 2. Partial (1 of 2) -> FAIL
    assert.equal(
      mergeFn(makeAudit([selA]) as never, [mkOutcome(selA, c1)], expectedTwo).passed,
      false,
      `${label}: partial 1/2 must fail`,
    );
    // 3. Duplicate (same key twice) -> FAIL
    assert.equal(
      mergeFn(makeAudit([selA]) as never, [mkOutcome(selA, c1), mkOutcome(selA, c1)], expectedTwo).passed,
      false,
      `${label}: duplicate key must fail`,
    );
    // 4. Wrong key -> FAIL
    assert.equal(
      mergeFn(makeAudit([selA]) as never, [mkOutcome(selA, c1), mkOutcome(selA, cWrong)], expectedTwo).passed,
      false,
      `${label}: wrong key must fail`,
    );
    // 5. Exact unique 2/2 -> PASS
    assert.equal(
      mergeFn(makeAudit([selA]) as never, [mkOutcome(selA, c1), mkOutcome(selA, c2)], expectedTwo).passed,
      true,
      `${label}: exact unique 2/2 must pass`,
    );
    // 6. True 0-target with passing base audit -> PASS
    assert.equal(
      mergeFn(makeAudit([selA]) as never, [], { expectedTargets: [] }).passed,
      true,
      `${label}: true zero-target must pass`,
    );
  }

  // 7. Same contract shared across 2 families (selA + selB), only selA returned -> selB MUST FAIL (no borrowing!)
  const crossExpected = {
    expectedTargets: [
      { contractAddress: c1, selector: selA },
      { contractAddress: c1, selector: selB },
    ],
  };
  const crossRes = mergeRule43IntoAuditReport(makeAudit([selA, selB]) as never, [mkOutcome(selA, c1)], crossExpected);
  assert.equal(crossRes.passed, false);
  assert.equal(crossRes.familyResults.get(selA)?.passed, true);
  assert.equal(crossRes.familyResults.get(selB)?.passed, false);
  assert(
    crossRes.familyResults.get(selB)?.failureReasons.some((r) => /0x0000.*0001.*missing/i.test(r)),
    "missing target on shared contract must fail selB explicitly",
  );
});

test("A03/A04/A05/A06: strict refreshCompletenessOk, isolated vs global admission, incremental invalidation, and 3-entrypoint proof parity", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "a03-a06-admission-"));
  try {
    const venuesRoot = join(tmp, "venues");
    const acceptanceRoot = join(tmp, "acceptance");
    const receiptPath = join(acceptanceRoot, "protocol-acceptance-receipt.json");
    const head = 26_650_000;
    const anchor = head - 10;
    const fp = computeAcceptanceCapabilityFingerprints(LISTENER_SRC_ROOT);

    const mkFamily = (hex: string, domain: "swap" | "claim", enabled: boolean) => {
      const sel = `0x${hex}`;
      const dir = join(venuesRoot, `selector-${hex}-family`);
      mkdirSync(join(dir, "programs"), { recursive: true });
      writeFileSync(
        join(dir, `selector-${hex}.json`),
        JSON.stringify({
          selector: sel,
          domain,
          activation: { enabled, envKey: `SEARCHER_FAMILY_SELECTOR_${hex.toUpperCase()}_ENABLED` },
        }),
      );
      writeFileSync(join(dir, "edge-discovery.json"), JSON.stringify({ version: 1, selector: sel }));
      writeFileSync(join(dir, "programs", "p0.program.json"), JSON.stringify({ id: `p0-${hex}` }));
      return { sel, dir, envKey: `SEARCHER_FAMILY_SELECTOR_${hex.toUpperCase()}_ENABLED`, digest: computeFamilySemanticDigest(dir) };
    };

    const famA = mkFamily("aaaaaaaa", "swap", true);
    const famB = mkFamily("bbbbbbbb", "swap", true);
    const famC = mkFamily("cccccccc", "swap", false);
    const famDormant = mkFamily("dddddddd", "swap", false);
    const famClaim = mkFamily("eeeeeeee", "claim", false);

    const passMetrics = (refreshCompletenessOk?: boolean) => ({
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
      ...(refreshCompletenessOk !== undefined ? { refreshCompletenessOk } : {}),
    });

    const baseReceipt = (overrides: Record<string, unknown> = {}) => ({
      schemaVersion: 1 as const,
      tableAnchorBlock: anchor,
      tableAnchorBlockHash: `0x${"11".repeat(32)}`,
      tableUpdatedAtMs: Date.now(),
      refreshIntervalBlocks: 14400,
      capabilityFingerprints: fp,
      globalTouchIntegrity: {
        gate4Required: true,
        reportPresent: true,
        engineVerified: true,
        globalSingletonViolations: [] as string[],
        rule43Status: "PASS" as const,
        rule43MissingCount: 0,
        rule43DuplicateCount: 0,
        rule43UnexpectedCount: 0,
      },
      families: {
        [famA.sel]: {
          selector: famA.sel,
          status: "PASS" as const,
          semanticDigest: famA.digest,
          verifiedAtMs: Date.now(),
          anchorBlock: anchor,
          metrics: passMetrics(true),
          programs: [],
          failureReasons: [],
        },
        [famB.sel]: {
          selector: famB.sel,
          status: "FAIL" as const,
          semanticDigest: famB.digest,
          verifiedAtMs: Date.now(),
          anchorBlock: anchor,
          metrics: passMetrics(false),
          programs: [],
          failureReasons: ["Rule 4.3 INCONCLUSIVE (family-scoped)"],
        },
        [famDormant.sel]: {
          selector: famDormant.sel,
          status: "PASS" as const,
          semanticDigest: famDormant.digest,
          verifiedAtMs: Date.now(),
          anchorBlock: anchor,
          metrics: {
            selectorTxCount: 0,
            physicalExcludedTxCount: 0,
            validSelectorTxCount: 0,
            coveredTxCount: 0,
            txDiscoveryPct: null,
            discoveredEdges: 0,
            objectiveExcludedEdges: 0,
            effectiveQuotableEdges: 0,
            quotedEdges: 0,
            effectiveQuotedPct: null,
            allProgramsVerified: true,
            dormantZeroTx: true,
          },
          programs: [],
          failureReasons: [],
        },
        [famClaim.sel]: {
          selector: famClaim.sel,
          status: "PASS" as const,
          semanticDigest: famClaim.digest,
          verifiedAtMs: Date.now(),
          anchorBlock: anchor,
          metrics: {
            claimAcceptanceSchemaVersion: 2,
            selectorTxCount: 10,
            physicalExcludedTxCount: 0,
            validSelectorTxCount: 10,
            coveredTxCount: 10,
            fullTxDiscoveryPct: 100,
            txDiscoveryPct: 100,
            discoveredEdges: 5,
            objectiveExcludedEdges: 0,
            effectiveQuotableEdges: 5,
            quotedEdges: 5,
            effectiveQuotedPct: 100,
            allProgramsVerified: true,
            refreshCompletenessOk: true,
          },
          programs: [],
          failureReasons: [],
        },
      },
      ...overrides,
    });

    // --- A03: refreshCompletenessOk undefined / false / true + dormant zero-edge + missing Gate 4 report + Claim missing tables ---
    for (const badVal of [undefined, false] as const) {
      writeAcceptanceReceiptAtomic(receiptPath, baseReceipt({
        families: {
          [famA.sel]: {
            ...baseReceipt().families[famA.sel],
            metrics: passMetrics(badVal),
          },
        },
      }));
      const resBad = evaluateAcceptanceReleaseAdmission({
        venuesRoot,
        receiptPath,
        currentHead: head,
        explicitSelectors: [famA.sel],
        listenerSrcRoot: LISTENER_SRC_ROOT,
        requireCapabilityFingerprints: true,
      });
      assert.equal(resBad.passed, false, `A03: refreshCompletenessOk=${String(badVal)} must reject active family`);
    }

    // Dormant zero-edge family passes without producing executable edges; Claim without sealed tables rejects!
    writeAcceptanceReceiptAtomic(receiptPath, baseReceipt());
    const dormantOk = evaluateAcceptanceReleaseAdmission({
      venuesRoot,
      receiptPath,
      currentHead: head,
      explicitSelectors: [famDormant.sel],
      listenerSrcRoot: LISTENER_SRC_ROOT,
      requireCapabilityFingerprints: true,
    });
    assert.equal(dormantOk.passed, true, "A03: dormant zero-edge family retains original zero-edge rule");

    const claimMissingTables = evaluateAcceptanceReleaseAdmission({
      venuesRoot,
      receiptPath,
      currentHead: head,
      explicitSelectors: [famClaim.sel],
      listenerSrcRoot: LISTENER_SRC_ROOT,
      requireCapabilityFingerprints: true,
    });
    assert.equal(claimMissingTables.passed, false, "A03: Claim PASS without sealed claimBindings/claimTouchBindings must reject");

    // Gate 4 required but missing report -> global block!
    writeAcceptanceReceiptAtomic(receiptPath, baseReceipt({
      globalTouchIntegrity: {
        gate4Required: true,
        reportPresent: false,
        engineVerified: false,
        globalSingletonViolations: ["gate4_report_missing"],
        rule43Status: "NOT_EXECUTED",
        rule43MissingCount: 0,
        rule43DuplicateCount: 0,
        rule43UnexpectedCount: 0,
      },
    }));
    const missingReport = evaluateAcceptanceReleaseAdmission({
      venuesRoot,
      receiptPath,
      currentHead: head,
      selectionMode: "auto",
      listenerSrcRoot: LISTENER_SRC_ROOT,
      requireCapabilityFingerprints: true,
    });
    assert.equal(missingReport.passed, false);
    assert(missingReport.globalViolations.length > 0);

    // --- A04: auto admits A (+ dormant), lists B & C exclusion reasons; explicit B / empty / global failure reject ---
    writeAcceptanceReceiptAtomic(receiptPath, baseReceipt());
    const autoAdm = evaluateAcceptanceReleaseAdmission({
      venuesRoot,
      receiptPath,
      currentHead: head,
      selectionMode: "auto",
      listenerSrcRoot: LISTENER_SRC_ROOT,
      requireCapabilityFingerprints: true,
    });
    assert.equal(autoAdm.passed, true);
    assert.deepEqual(autoAdm.allowedSelectors, [famA.sel, famDormant.sel]);
    assert(autoAdm.excludedBySelector[famB.sel]?.some((r) => /FAIL|INCONCLUSIVE/i.test(r)));
    assert(autoAdm.excludedBySelector[famC.sel]?.some((r) => /missing acceptance record/i.test(r)));

    const explicitB = evaluateAcceptanceReleaseAdmission({
      venuesRoot,
      receiptPath,
      currentHead: head,
      selectionMode: "explicit",
      explicitSelectors: [famB.sel],
      listenerSrcRoot: LISTENER_SRC_ROOT,
      requireCapabilityFingerprints: true,
    });
    assert.equal(explicitB.passed, false, "A04: explicitly requesting excluded family B must reject");

    const explicitEmpty = evaluateAcceptanceReleaseAdmission({
      venuesRoot,
      receiptPath,
      currentHead: head,
      selectionMode: "explicit",
      explicitSelectors: [],
      listenerSrcRoot: LISTENER_SRC_ROOT,
      requireCapabilityFingerprints: true,
    });
    assert.equal(explicitEmpty.passed, false, "A04: explicit empty selector set must reject");

    // --- A06: 3 formal entrypoints (Preflight, Packaging, Startup) produce identical verdicts across all 4 cases ---
    const runThreeEntrypoints = async (env: Record<string, string>, explicit?: readonly string[]) => {
      const preflight = await (async () => {
        try {
          const r = await ensureReleaseProtocolAcceptance({
            venuesRoot,
            acceptanceRoot,
            currentHead: head,
            environment: env,
            explicitSelectors: explicit,
            listenerSrcRoot: LISTENER_SRC_ROOT,
            requireCapabilityFingerprints: true,
            runAcceptance: async () => {},
            runCapabilityChecks: async () => ({ passed: true }),
          });
          return { passed: r.readiness.passed, allowed: [...r.readiness.allowedSelectors] };
        } catch (err) {
          return { passed: false, allowed: [] as string[], error: (err as Error).message };
        }
      })();
      const packaging = (() => {
        try {
          const r = resolveSealedPackageFamilyActivation({
            venuesRoot,
            receiptPath,
            currentHead: head,
            environment: env,
            explicitSelectors: explicit,
            listenerSrcRoot: LISTENER_SRC_ROOT,
            requireCapabilityFingerprints: true,
            enforceLaunchReady: true,
          });
          return { passed: Boolean(r.readiness?.passed), allowed: [...r.activeSelectors] };
        } catch (err) {
          return { passed: false, allowed: [] as string[], error: (err as Error).message };
        }
      })();
      const startup = (() => {
        try {
          const r = assertProtocolAcceptanceLaunchReady({
            venuesRoot,
            receiptPath,
            currentHead: head,
            environment: env,
            explicitSelectors: explicit,
            listenerSrcRoot: LISTENER_SRC_ROOT,
            requireCapabilityFingerprints: true,
            enforcement: "enforce",
          });
          return { passed: r.passed, allowed: [...r.allowedSelectors] };
        } catch (err) {
          return { passed: false, allowed: [] as string[], error: (err as Error).message };
        }
      })();
      return { preflight, packaging, startup };
    };

    const envOnlyA = {
      [famA.envKey]: "1",
      [famB.envKey]: "0",
      [famC.envKey]: "0",
      [famDormant.envKey]: "0",
      [famClaim.envKey]: "0",
    };

    // Case 1 (A06): Only unselected family B failed -> ALL 3 PASS with allowed=[famA]
    writeAcceptanceReceiptAtomic(receiptPath, baseReceipt());
    const c1 = await runThreeEntrypoints(envOnlyA, [famA.sel]);
    assert.deepEqual(c1.preflight, { passed: true, allowed: [famA.sel] });
    assert.deepEqual(c1.packaging, { passed: true, allowed: [famA.sel] });
    assert.deepEqual(c1.startup, { passed: true, allowed: [famA.sel] });

    // Case 2 (A06): Missing touch fingerprint -> ALL 3 REJECT and touch stamp NOT forged on disk
    writeAcceptanceReceiptAtomic(receiptPath, baseReceipt({
      capabilityFingerprints: mergeVerifiedCapabilityFingerprints(
        null,
        fp,
        Object.keys(fp.capabilities).filter((k) => k !== "touch"),
      ),
    }));
    const c2 = await runThreeEntrypoints(envOnlyA, [famA.sel]);
    assert.equal(c2.preflight.passed, false);
    assert.equal(c2.packaging.passed, false);
    assert.equal(c2.startup.passed, false);
    assert.equal(readAcceptanceReceipt(receiptPath)?.capabilityFingerprints?.capabilities.touch, undefined);

    // Case 3 (A06): Expired anchor -> ALL 3 REJECT
    writeAcceptanceReceiptAtomic(receiptPath, baseReceipt({ tableAnchorBlock: head - (ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS + 1) }));
    const c3 = await runThreeEntrypoints(envOnlyA, [famA.sel]);
    assert.equal(c3.preflight.passed, false);
    assert.equal(c3.packaging.passed, false);
    assert.equal(c3.startup.passed, false);

    // Case 4 (A06): Global singleton/reconciliation failure -> ALL 3 REJECT even when requesting only famA
    writeAcceptanceReceiptAtomic(receiptPath, baseReceipt({
      globalTouchIntegrity: {
        gate4Required: true,
        reportPresent: true,
        engineVerified: false,
        globalSingletonViolations: ["global_fallback_manager_0xdead"],
        rule43Status: "FAIL",
        rule43MissingCount: 1,
        rule43DuplicateCount: 0,
        rule43UnexpectedCount: 0,
      },
    }));
    const c4 = await runThreeEntrypoints(envOnlyA, [famA.sel]);
    assert.equal(c4.preflight.passed, false);
    assert.equal(c4.packaging.passed, false);
    assert.equal(c4.startup.passed, false);

    // Case 5 (A06): Isolated `engineVerified: false` alone (0 singleton/reconciliation errors) -> ALL 3 REJECT
    writeAcceptanceReceiptAtomic(receiptPath, baseReceipt({
      globalTouchIntegrity: {
        gate4Required: true,
        reportPresent: true,
        engineVerified: false,
        globalSingletonViolations: [],
        rule43Status: "INCONCLUSIVE",
        rule43MissingCount: 0,
        rule43DuplicateCount: 0,
        rule43UnexpectedCount: 0,
      },
    }));
    const c5 = await runThreeEntrypoints(envOnlyA, [famA.sel]);
    assert.equal(c5.preflight.passed, false);
    assert.equal(c5.packaging.passed, false);
    assert.equal(c5.startup.passed, false);
    assert.match(c5.startup.error ?? "", /global touch engine proof not verified/);

    // --- A05: editing Family B changes B's semanticDigest without invalidating Family A ---
    const digestABefore = computeFamilySemanticDigest(famA.dir);
    const digestBBefore = computeFamilySemanticDigest(famB.dir);
    writeFileSync(join(famB.dir, "edge-discovery.json"), JSON.stringify({ version: 2, selector: famB.sel }));
    assert.equal(computeFamilySemanticDigest(famA.dir), digestABefore, "A05: changing Family B must not invalidate Family A");
    assert.notEqual(computeFamilySemanticDigest(famB.dir), digestBBefore, "A05: changing Family B must invalidate Family B");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("D01: AST reachability, per-entrypoint Evidence, every Gate 3 purpose call, Claim B02 import, and aliased payment bypasses are all caught and recover when restored", () => {
  const acceptancePath = join(LISTENER_SRC_ROOT, "searcher/test/protocol-acceptance-test.ts");
  const acceptanceSrc = readFileSync(acceptancePath, "utf8");
  const replayPath = join(LISTENER_SRC_ROOT, "searcher/live-dryrun-replay-cli.ts");
  const replaySrc = readFileSync(replayPath, "utf8");
  const claimSamplerPath = join(LISTENER_SRC_ROOT, "searcher/claim/claim-rule4-causal-replay.ts");
  const claimSamplerSrc = readFileSync(claimSamplerPath, "utf8");

  // Baseline real files pass cleanly
  assert.deepEqual(executionBoundaryViolations("src/searcher/test/protocol-acceptance-test.ts", acceptanceSrc), []);
  assert.deepEqual(executionBoundaryViolations("src/searcher/live-dryrun-replay-cli.ts", replaySrc), []);
  assert.deepEqual(executionBoundaryViolations("src/searcher/claim/claim-rule4-causal-replay.ts", claimSamplerSrc), []);

  // 1) Dead detached function cannot replace real reachable createProductionRuntime call
  const detachedSrc =
    acceptanceSrc.replaceAll("createProductionRuntime(", "unusedFactory(") +
    "\nfunction detached() { return createProductionRuntime({}); }\n";
  const detachedViolations = executionBoundaryViolations(
    "src/searcher/test/protocol-acceptance-test.ts",
    detachedSrc,
  );
  assert.ok(
    detachedViolations.some((v) => v.includes("createProductionRuntime")),
    `D01: unreferenced detached() function must NOT satisfy createProductionRuntime check, got: ${detachedViolations.join("; ")}`,
  );

  // 2) Disconnecting single-tx Evidence while batch keeps evaluateReplayOrderflowEvidence is caught
  const singleDisconnected = replaySrc.replace(
    "const backrunOrderflowVisibility = evaluateReplayOrderflowEvidence(",
    "const backrunOrderflowVisibility = disconnectedEvidence(",
  );
  assert.notEqual(singleDisconnected, replaySrc);
  const singleViolations = executionBoundaryViolations(
    "src/searcher/live-dryrun-replay-cli.ts",
    singleDisconnected,
  );
  assert.ok(
    singleViolations.some((v) => v.includes("single-tx replay entrypoint main missing evaluateReplayOrderflowEvidence")),
    `D01: disconnecting single-tx Evidence while batch keeps it must be caught, got: ${singleViolations.join("; ")}`,
  );

  // 3) Weakening ONE Gate 3 compileSqlTrialLegs call (undefined purpose, wrong quote-probe purpose, liveOptimization: undefined, caller skip)
  for (const [label, replacement] of [
    ["purpose: undefined", "purpose: undefined,"],
    ["purpose: quote-probe", 'purpose: "quote-probe",'],
    ["liveOptimization: undefined", "liveOptimization: undefined,"],
    ["caller skip switch", 'purpose: "acceptance-program-verify", skip: true,'],
  ] as const) {
    const mutated = acceptanceSrc.replace('purpose: "acceptance-program-verify",', replacement);
    assert.notEqual(mutated, acceptanceSrc, `fixture mutation must match for ${label}`);
    const v = executionBoundaryViolations("src/searcher/test/protocol-acceptance-test.ts", mutated);
    assert.ok(v.length > 0, `D01: Gate 3 mutation (${label}) must be caught`);
  }

  // 4) Claim B02 regression: re-importing ordinary rule4-causal-precision-replay.js inside claim-rule4-causal-replay.ts
  const claimReimport =
    'import { resolveSharedRule43CandidateTxs as leaked } from "../rule4-causal-precision-replay.js";\n' +
    claimSamplerSrc;
  const b02Violations = executionBoundaryViolations(
    "src/searcher/claim/claim-rule4-causal-replay.ts",
    claimReimport,
  );
  assert.ok(
    b02Violations.some((v) => v.includes("rule4-causal-precision-replay")),
    `D01/B02: Claim importing rule4-causal-precision-replay must be caught, got: ${b02Violations.join("; ")}`,
  );

  // 5) Payment/settlement bypass via destructuring alias, namespace property alias, or raw BuilderBundleExecutor in replay CLI
  const aliasPay = executionBoundaryViolations(
    "src/searcher/runtime/rogue-runtime.ts",
    `import * as fees from "../../shared/submission-fees.js";
     export function run() {
       const { planExecutionPayment: secretPlan } = fees;
       const fn = fees.computeSubmissionFees;
       return [secretPlan, fn];
     }`,
  );
  assert.ok(
    aliasPay.some((v) => v.includes("planExecutionPayment")) &&
      aliasPay.some((v) => v.includes("computeSubmissionFees")),
    `D01: aliased/destructured payment bypass must be caught, got: ${aliasPay.join("; ")}`,
  );

  const manualBuilderInReplay = executionBoundaryViolations(
    "src/searcher/live-dryrun-replay-cli.ts",
    replaySrc.replace("createReplayDryRunBackrunChannel({", "new BuilderBundleExecutor({"),
  );
  assert.ok(
    manualBuilderInReplay.some((v) => v.includes("BuilderBundleExecutor")),
    `D01: hand-constructing BuilderBundleExecutor in live-dryrun-replay-cli.ts must be caught`,
  );
});

test("INHERIT_CACHE: capability fingerprint tracks all compiler/touch/evidence seed files and compilerFingerprint change invalidates both Rule 4.3 & Claim caches", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "inherit-cache-"));
  try {
    const tmpSrc = join(tmpDir, "src");
    cpSync(LISTENER_SRC_ROOT, tmpSrc, {
      recursive: true,
      filter: (src) => !src.includes("/searcher/test/fixtures") && !src.includes("/searcher/venues/selector-native"),
    });

    const baseFp = computeAcceptanceCapabilityFingerprints(tmpSrc);
    for (const [id, relPath, expectedCap] of [
      ["D00", "searcher/execution/execution-leg-policy.ts", "compiler"],
      ["D01a", "searcher/execution/production-leg-compiler.ts", "compiler"],
      ["D01b", "searcher/adapter-credit-runtime.ts", "compiler"],
      ["D02", "searcher/venues/selector-source-identity.ts", "compiler"],
      ["D03", "shared/executor/botvm-v4-dynamic-compiler.ts", "compiler"],
      ["D04", "searcher/backrun/backrun-route-compiler.ts", "compiler"],
      ["D05", "searcher/claim/claim-touch-bindings.ts", "touch"],
      ["D06", "searcher/live-dryrun-replay-cli.ts", "evidence"],
    ] as const) {
      const target = join(tmpSrc, relPath);
      const prev = readFileSync(target, "utf8");
      try {
        writeFileSync(target, `${prev}\nexport const __inheritCapTest = 1;\n`);
        const nextFp = computeAcceptanceCapabilityFingerprints(tmpSrc);
        const scope = classifyAcceptanceInvalidationScope(baseFp, nextFp);
        assert.ok(
          scope.changedCapabilities.includes(expectedCap),
          `${id}: editing ${relPath} must change capability '${expectedCap}', got [${scope.changedCapabilities.join(",")}]`,
        );
        assert.ok(scope.invalidatedGates.length > 0, `${id}: invalidatedGates must be non-empty`);
      } finally {
        writeFileSync(target, prev);
      }
    }

    // K01 / K02: Protocol Rule 4.3 causal cache hits when identical & invalidates when compilerFingerprint changes
    const sel = "0x022c0d9f";
    const contractAddr = `0x${"62".repeat(20)}`;
    const txHash = `0x${"ab".repeat(32)}`;
    const ruleCachePath = join(tmpDir, "rule4-cache.json");
    let ruleSamples = 0;
    const targetSlice = { selector: sel, totalPhysicalPools: 4, bindingFingerprint: "test-bindings", boundEdges: [] };
    const [r1] = await runRule43CausalPrecisionGate({
      targets: [{ contractAddress: contractAddr, totalPhysicalPools: 4, candidateTxHashes: [txHash], families: [targetSlice] }],
      familySemanticDigestBySelector: new Map([[sel, "test-digest"]]),
      compilerFingerprint: "compiler-fp-v1",
      cacheFilePath: ruleCachePath,
      resolveCandidateTxs: async () => [txHash],
      probeTx: async () => {
        ruleSamples++;
        return {
          validTx: true,
          txHash,
          outcomesBySelector: new Map([[sel, { pre: [{ kind: "quoted", amountOut: 200n }, { kind: "quoted", amountOut: 400n }], post: [{ kind: "quoted", amountOut: 210n }, { kind: "quoted", amountOut: 420n }] }]]),
        };
      },
    });
    assert.equal(r1!.status, "PASS");
    assert.equal(ruleSamples, 1);

    const [r2] = await runRule43CausalPrecisionGate({
      targets: [{ contractAddress: contractAddr, totalPhysicalPools: 4, candidateTxHashes: [txHash], families: [targetSlice] }],
      familySemanticDigestBySelector: new Map([[sel, "test-digest"]]),
      compilerFingerprint: "compiler-fp-v1",
      cacheFilePath: ruleCachePath,
      resolveCandidateTxs: async () => [txHash],
      probeTx: async () => {
        ruleSamples++;
        throw new Error("K01: should have hit cache");
      },
    });
    assert.equal(r2!.status, "PASS");
    assert.equal(Boolean(r2!.cached), true);
    assert.equal(ruleSamples, 1);

    const [r3] = await runRule43CausalPrecisionGate({
      targets: [{ contractAddress: contractAddr, totalPhysicalPools: 4, candidateTxHashes: [txHash], families: [targetSlice] }],
      familySemanticDigestBySelector: new Map([[sel, "test-digest"]]),
      compilerFingerprint: "compiler-fp-v2-mutated",
      cacheFilePath: ruleCachePath,
      resolveCandidateTxs: async () => [txHash],
      probeTx: async () => {
        ruleSamples++;
        const unchanged = [{ kind: "quoted" as const, amountOut: 200n }, { kind: "quoted" as const, amountOut: 400n }];
        return {
          validTx: true,
          txHash,
          outcomesBySelector: new Map([[sel, { pre: unchanged, post: unchanged }]]),
        };
      },
    });
    assert.equal(ruleSamples, 2, "K02: changed compilerFingerprint must invalidate cache and re-sample");
    assert.equal(r3!.cached, undefined);
    assert.equal(r3!.status, "FAIL");

    // Claim Rule 4.3 causal cache hits when identical & invalidates when compilerFingerprint changes
    const claimCachePath = join(tmpDir, "claim-rule4-cache.json");
    let claimSamples = 0;
    const claimTargets = [
      {
        selector: "0xbc25cf77",
        contractAddress: contractAddr,
        totalTargets: 2,
        bindingFingerprint: "claim-fp-1",
        boundInstances: [],
      },
    ];
    const [c1] = await runClaimRule43CausalPrecisionGate({
      targets: claimTargets,
      familySemanticDigest: "claim-digest-1",
      compilerFingerprint: "compiler-fp-v1",
      cacheFilePath: claimCachePath,
      resolveCandidateTxs: async () => [txHash],
      probeTx: async () => {
        claimSamples++;
        return {
          validTx: true,
          txHash,
          pre: [{ kind: "read", signature: "a1" }, { kind: "read", signature: "a2" }],
          post: [{ kind: "read", signature: "b1" }, { kind: "read", signature: "b2" }],
        };
      },
    });
    assert.equal(c1!.status, "PASS");
    assert.equal(claimSamples, 1);

    const [c2] = await runClaimRule43CausalPrecisionGate({
      targets: claimTargets,
      familySemanticDigest: "claim-digest-1",
      compilerFingerprint: "compiler-fp-v1",
      cacheFilePath: claimCachePath,
      resolveCandidateTxs: async () => [txHash],
      probeTx: async () => {
        claimSamples++;
        throw new Error("K01: Claim Rule 4.3 should have hit cache");
      },
    });
    assert.equal(c2!.status, "PASS");
    assert.equal(Boolean(c2!.cached), true);
    assert.equal(claimSamples, 1);

    const [c3] = await runClaimRule43CausalPrecisionGate({
      targets: claimTargets,
      familySemanticDigest: "claim-digest-1",
      compilerFingerprint: "compiler-fp-v2-mutated",
      cacheFilePath: claimCachePath,
      resolveCandidateTxs: async () => [txHash],
      probeTx: async () => {
        claimSamples++;
        return {
          validTx: true,
          txHash,
          pre: [{ kind: "read", signature: "a1" }, { kind: "read", signature: "a2" }],
          post: [{ kind: "read", signature: "a1" }, { kind: "read", signature: "a2" }],
        };
      },
    });
    assert.equal(claimSamples, 2, "changed compilerFingerprint must invalidate Claim Rule 4.3 cache");
    assert.equal(c3!.cached, undefined);
    assert.equal(c3!.status, "FAIL");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
