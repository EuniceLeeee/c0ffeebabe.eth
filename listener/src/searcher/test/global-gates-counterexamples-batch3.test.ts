import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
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
import { writeTouchBindingsTableAtomic } from "../parquet-edge-touch-bindings.js";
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
