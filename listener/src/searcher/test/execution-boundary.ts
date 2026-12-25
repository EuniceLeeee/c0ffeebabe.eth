import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";

export const GUARDED_ACCEPTANCE_HOSTS = new Set([
  "test/protocol-acceptance-test.ts",
  "test/protocol-acceptance-cli.ts",
]);

const LIVE_NO_OFFLINE_ANALYSIS_EXEMPT_FILES = new Set([
  "backrun/state-stream-historical-replay.ts",
]);

const LIVE_FORBIDDEN_OFFLINE_FILENAME_RE =
  /(?:replay-engine|postmortem|gap-report|competitor-triage|missed-arb|unwon-submission)/i;

const LIVE_FORBIDDEN_OFFLINE_IMPORT_RE =
  /(?:^|\/)(?:competitor-triage|live-run-victim-selector|live-run-gap-report|live-dryrun-replay-cli|orderflow-evidence|call-tree-pool-folding)(?:\.(?:js|ts|mts|mjs|cjs))?$/;

const LIVE_FORBIDDEN_TRACE_RPC_LITERALS = new Set([
  "debug_traceBlockByNumber",
  "debug_traceTransaction",
  "trace_block",
  "trace_replayBlockTransactions",
  "trace_transaction",
  "trace_replayTransaction",
]);

const FORBIDDEN_PARALLEL_REPLAY_SCRIPT_RE =
  /^scripts\/(?:replay-victim|victim-replay|gap-report|missed-arb|competitor-triage)(?:[.-][^/]*)?\.(?:mjs|js|cjs|ts|mts|py|sh)$/i;

const REPLAY_WRAPPER_GUARDED_FILES = new Set([
  "competitor-triage.ts",
  "live-run-gap-report.ts",
  "live-run-victim-selector.ts",
  "live-dryrun-replay-cli.ts",
  "venues/call-tree-pool-folding.ts",
]);

const REPLAY_FORBIDDEN_WRAPPER_VAR_NAME_RE =
  /(?:KNOWN_POOL_WRAPPER|KNOWN_FEEDER|WRAPPER_PREFIX|FEEDER_PREFIX|HARDCODED_WRAPPER|PROTOCOL_WRAPPER|PROPAMM_SELECTOR|INTERNAL_SUB_SELECTOR|KNOWN_SWAP_SELECTOR)/i;

const REPLAY_ALLOWED_UNIVERSAL_SELECTOR_SETS = new Set([
  "SKIPPED_UTILITY_SELECTORS",
  "INTERNAL_LP_BOOKKEEPING_SELECTORS",
  "KNOWN_SIGNED_ORDER_SELECTORS",
]);

const REPLAY_FORBIDDEN_HARDCODED_PROTOCOL_HEX_LITERALS = new Set([
  "0x9908fc8b",
  "0xe24f0884",
  "0x7c6c84af",
  "0x171755b1",
  "0xe8447019",
  "0x30a88bf8",
  "0x71e790dd",
  "0x99ab7c1c",
  "0xe844701934d9c6085b292e428f41b911cc0b3872",
  "0x30a88bf894d1b806125a23ebf23d715496fd7102",
  "0x71e790dd841c8a9061487cb3e78c288e75ce0b3d",
  "0x99ab7c1c5eab47801f7937075998527a550fba8a",
]);

function isProtectedLivePath(path: string): boolean {
  if (LIVE_NO_OFFLINE_ANALYSIS_EXEMPT_FILES.has(path)) return false;
  return (
    path === "main.ts" ||
    path === "production-runtime.ts" ||
    path.startsWith("runtime/") ||
    path.startsWith("backrun/") ||
    path.startsWith("execution/") ||
    path.startsWith("orderflow/") ||
    path.startsWith("detector/")
  );
}

/**
 * Repo-wide `[live-no-offline-analysis]` guard for `scripts/`: forbids standalone parallel
 * replay/postmortem/gap-report CLIs outside the unified `searcher:replay-live` entry.
 */
export function liveNoOfflineAnalysisRepoViolations(
  files: ReadonlyArray<{ readonly relFromRepo: string; readonly text?: string }>,
): string[] {
  const out: string[] = [];
  for (const { relFromRepo } of files) {
    const norm = relFromRepo.replaceAll("\\", "/");
    if (FORBIDDEN_PARALLEL_REPLAY_SCRIPT_RE.test(norm)) {
      out.push(
        `[live-no-offline-analysis] ${norm}: standalone parallel replay/analysis script is forbidden; extend searcher:replay-live (live-dryrun-replay-cli.ts + live-run-gap-report.ts)`,
      );
    }
  }
  return out;
}

const OPTIMIZATION_POLICY_FLAG_PROPS = new Set([
  "streamlineExactClearApproval",
  "persistentEnsureAllowance",
  "elideEnclosingFlowBoundaryChecks",
]);

const FORBIDDEN_CALLER_EXEMPTION_PROPS = new Set([
  "skip",
  "skipOptimization",
  "skipChecks",
  "exempt",
  "exemption",
  "allowWildcard",
  "bypass",
]);

const VALID_EXECUTION_LEG_PURPOSE_LITERALS = new Set([
  "quote-probe",
  "execution-flow",
  "acceptance-program-verify",
]);

const UNIFIED_COMPILER_FORBIDDEN_LEGACY_FILES = new Set([
  "rule4-causal-precision-replay.ts",
  "quoted-edge-funnel-gate.ts",
  "test/protocol-acceptance-test.ts",
]);

const LEGACY_TRIAL_COMPILER_SYMBOLS = new Set([
  "compileSqlTrialLegs",
  "compileSqlTrialLegsForPurpose",
]);

const PRODUCTION_COMPILER_SYMBOLS = new Set([
  "compileProductionCandidateLegs",
  "compileProductionDirectCandidateLegsSync",
]);

const CLAIM_ROOT_ADAPTER_ALLOWED_FILES = new Set([
  "claim/claim-exit-planner.ts",
  "templates/path-template.ts",
  "venues/selector-native-claim-discovery.ts",
]);

const OPTIMIZATION_POLICY_ALLOWED_FILES = new Set([
  "execution/execution-leg-policy.ts",
  "venues/declarative-execution.ts",
  "venues/declarative-immutable-topology.ts",
  "venues/selector-source-issued-route.ts",
]);

const EXECUTION_LEG_BRAND_ALLOWED_FILES = new Set([
  "execution/execution-leg-policy.ts",
  "execution/execution-leg-session.ts",
]);

export const CENTRAL_ZERO_HARDCODE_TOUCH_ROOTS = Object.freeze([
  "src/searcher/venues/production-pool-log-scopes.ts",
  "src/searcher/venues/sql-edge-price-log-scopes.ts",
  "src/searcher/pool-leg-refresh.ts",
  "src/searcher/sql-pool-leg-resolver.ts",
  "src/searcher/sql-edge-live-producer.ts",
  "src/searcher/parquet-edge-touch-bindings.ts",
  "src/searcher/sql-oracle-touch-dependencies.ts",
  "src/searcher/claim/claim-touch-bindings.ts",
  "src/searcher/rule4-causal-precision-replay.ts",
  "src/searcher/claim/claim-rule4-causal-replay.ts",
  "src/searcher/blockscan-touched-state.ts",
  "src/searcher/backrun/victim-touch.ts",
]);

const ALLOWED_UNIVERSAL_ADDRESSES = new Set([
  "0x0000000000000000000000000000000000000000",
  "0x0000000000000000000000000000000000000001",
  "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", // WETH
  "0x000000000022d473030f116ddee9f6b43ac78ba3", // Permit2
  "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", // Native ETH sentinel
]);

const ALLOWED_UNIVERSAL_TOPICS = new Set([
  "0x0000000000000000000000000000000000000000000000000000000000000000",
  "0x0000000000000000000000000000000000000000000000000000000000000001",
  "0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", // ERC-20 Transfer
  "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925", // ERC-20 Approval
  "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c", // WETH Deposit
  "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65", // WETH Withdrawal
]);

const ALLOWED_UNIVERSAL_INTERFACE_MEMBER_RE =
  /^(?:function\s+(?:balanceOf|allowance|decimals|symbol|name|totalSupply|record|getEthBalance)\s*\(|event\s+(?:Transfer|Approval|Deposit|Withdrawal)\s*\()/;

const ALLOWED_TOUCHED_DISK_READERS = new Set([
  "src/searcher/build-selector-execution-source.ts",
  "src/searcher/build-declarative-production.ts",
  "src/searcher/test/boundary.ts",
]);

const TRANSITIVE_TOUCH_PLATFORM_BOUNDARY_FILES = new Set([
  "src/searcher/parquet-trace-engine.ts",
  "src/searcher/parquet-trace-worker.mjs",
  "src/searcher/sql-incremental-window-cli.ts",
  "src/searcher/quoted-edge-funnel-gate.ts",
  "src/searcher/strict-production-runtime-session.ts",
  "src/searcher/strict-ready-graph-view.ts",
  "src/searcher/adapter-credit-runtime.ts",
  "src/searcher/adapter-family-graph-runtime.ts",
  "src/searcher/venues/production-family-composition.ts",
  "src/searcher/venues/family-capability-catalog.ts",
  "src/searcher/venues/runtime-execution.ts",
  "src/searcher/venues/adapter-family-runtime.ts",
  "src/searcher/venues/adapter-family-plugin.ts",
  "src/searcher/venues/adapter-request-program.ts",
  "src/searcher/venues/selector-native-sql-trial.ts",
  "src/searcher/venues/selector-native-sql-live-binding.ts",
  "src/searcher/venues/selector-native-sql-live-materializer.ts",
  "src/searcher/venues/selector-source-identity.ts",
  "src/searcher/venues/route-state-resources.ts",
  "src/searcher/venues/settlement-asset-ranking-activity.ts",
  "src/searcher/venues/canonical-value.ts",
  "src/searcher/venues/declarative-values.ts",
  "src/searcher/venues/address-fast.ts",
  "src/searcher/unadapted-activity-radar.ts",
  "src/searcher/venues/blockscan-state-capability.ts",
  "src/searcher/venues/declarative-credit-domain.ts",
  "src/searcher/venues/declarative-execution.ts",
  "src/searcher/venues/declarative-immutable-topology.ts",
  "src/searcher/venues/selector-native-discovery.ts",
  "src/searcher/venues/route-leg-adapter.ts",
]);

const TRANSITIVE_TOUCH_PLATFORM_BOUNDARY_PREFIXES = [
  "src/searcher/generated/",
  "src/searcher/venues/selector-native/",
  "src/searcher/venues/production-families/",
  "src/searcher/planner/",
  "src/searcher/solver/",
  "src/searcher/simulator/",
  "src/searcher/witness-replay/",
];

const RELATIVE_IMPORT_RE =
  /(?:import|export)\s+(?!type\b)(?:[\s\S]*?\s+from\s+)?["'](\.[^"']+)["']|import\(\s*["'](\.[^"']+)["']\s*\)/g;

/**
 * Pure zero-allowlist central Touch / Oracle / Claim-Touch / Rule 4.3 hardcode checker.
 * Rejects 4-byte protocol selectors, non-universal 20-byte addresses, non-universal
 * 32-byte topics, and protocol-specific `new Interface([...])` ABI literals.
 */
export function centralTouchHardcodeViolations(relFile: string, text: string): string[] {
  const rel = relFile.replaceAll("\\", "/");
  const failures: string[] = [];
  for (const m of text.matchAll(/\b0x[0-9a-fA-F]{8}\b/g)) {
    const sel4 = m[0].toLowerCase();
    failures.push(
      `[touched-declarative-only] ${rel}: hardcoded 4-byte protocol selector ${sel4} is forbidden in central touch/refresh/oracle engine; declare in family touched.json`,
    );
  }
  for (const m of text.matchAll(/\b0x[0-9a-fA-F]{40}\b/g)) {
    const addr = m[0].toLowerCase();
    if (!ALLOWED_UNIVERSAL_ADDRESSES.has(addr)) {
      failures.push(
        `[touched-declarative-only] ${rel}: hardcoded protocol address ${addr} is forbidden in central touch/refresh/oracle engine; declare in family touched.json`,
      );
    }
  }
  for (const m of text.matchAll(/\b0x[0-9a-fA-F]{64}\b/g)) {
    const topic = m[0].toLowerCase();
    if (!ALLOWED_UNIVERSAL_TOPICS.has(topic)) {
      failures.push(
        `[touched-declarative-only] ${rel}: hardcoded protocol topic ${topic} is forbidden in central touch/refresh/oracle engine; declare in family touched.json`,
      );
    }
  }
  if (text.includes("Interface")) {
    const tree = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      if (ts.isNewExpression(node)) {
        const expr = node.expression;
        const name = ts.isIdentifier(expr)
          ? expr.text
          : ts.isPropertyAccessExpression(expr)
            ? expr.name.text
            : "";
        if (name === "Interface" && node.arguments && node.arguments.length > 0) {
          const arg0 = node.arguments[0]!;
          if (ts.isArrayLiteralExpression(arg0)) {
            for (const elem of arg0.elements) {
              if (ts.isStringLiteralLike(elem)) {
                const sig = elem.text.trim();
                if (!ALLOWED_UNIVERSAL_INTERFACE_MEMBER_RE.test(sig)) {
                  failures.push(
                    `[touched-declarative-only] ${rel}: hardcoded protocol ABI "${sig}" in new Interface(...) is forbidden in central touch/oracle engine; declare in family touched.json`,
                  );
                }
              }
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
  }
  return failures;
}

/**
 * Transitive dependency walk from all 12 central Touch / Oracle / Claim-Touch / Rule 4.3 roots.
 * Ensures newly added helper modules imported directly or indirectly by central Touch code
 * cannot smuggle hardcoded selectors, addresses, topics, or protocol ABIs.
 */
export function walkCentralTouchTransitiveViolations(
  listenerRoot: string,
  rootFiles: readonly string[] = CENTRAL_ZERO_HARDCODE_TOUCH_ROOTS,
): string[] {
  const resolvedRoot = resolve(listenerRoot);
  const visited = new Set<string>();
  const queue: string[] = [];
  const failures: string[] = [];

  const enqueueRel = (rel: string) => {
    const normalized = rel.replaceAll("\\", "/");
    if (visited.has(normalized)) return;
    if (!normalized.startsWith("src/searcher/")) return;
    if (normalized.startsWith("src/searcher/test/")) return;
    if (TRANSITIVE_TOUCH_PLATFORM_BOUNDARY_FILES.has(normalized)) return;
    if (TRANSITIVE_TOUCH_PLATFORM_BOUNDARY_PREFIXES.some((p) => normalized.startsWith(p))) return;
    const abs = resolve(resolvedRoot, normalized);
    if (!existsSync(abs)) return;
    visited.add(normalized);
    queue.push(normalized);
  };

  for (const r of rootFiles) enqueueRel(r);

  while (queue.length > 0) {
    const rel = queue.shift()!;
    const abs = resolve(resolvedRoot, rel);
    const text = readFileSync(abs, "utf8");
    failures.push(...centralTouchHardcodeViolations(rel, text));

    RELATIVE_IMPORT_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = RELATIVE_IMPORT_RE.exec(text)) !== null) {
      const spec = m[1] || m[2];
      if (!spec) continue;
      const base = resolve(dirname(abs), spec);
      const candidates = /\.(?:js|mjs|cjs)$/i.test(base)
        ? [
            base.replace(/\.(?:js|mjs|cjs)$/i, ".ts"),
            base.replace(/\.(?:js|mjs|cjs)$/i, ".mts"),
            base.replace(/\.(?:js|mjs|cjs)$/i, ".mjs"),
            base,
          ]
        : [`${base}.ts`, `${base}.mts`, `${base}.mjs`, `${base}.js`, base];
      for (const cand of candidates) {
        if (!existsSync(cand)) continue;
        const targetRel = relative(resolvedRoot, cand).replaceAll("\\", "/");
        if (!targetRel.startsWith("..")) {
          enqueueRel(targetRel);
          break;
        }
      }
    }
  }
  return failures;
}

/**
 * Forbids independent disk reads of `touched.json`, retired `oracle.json`, or retired
 * `shared-touched.json` outside the unified declarative compiler.
 * Ordinary unit tests under `src/searcher/test/` remain 100% exempt (0 gates), while the two
 * formal acceptance hosts (`protocol-acceptance-test.ts`, `protocol-acceptance-cli.ts`) ARE guarded.
 */
export function touchedDiskReadViolations(relFile: string, text: string): string[] {
  const rel = relFile.replaceAll("\\", "/");
  if (ALLOWED_TOUCHED_DISK_READERS.has(rel)) return [];
  const shortPath = rel.replace(/^src\/searcher\//, "");
  if (shortPath.startsWith("test/") && !GUARDED_ACCEPTANCE_HOSTS.has(shortPath)) return [];
  if (/(?:readFile|readFileSync|existsSync|join|resolve)\s*\([^)]*["'](?:oracle|touched|shared-touched)\.json["']/.test(text)) {
    return [
      `[touched-single-loader] ${rel}: must not independently read oracle.json, touched.json, or shared-touched.json from disk; consume compiled catalog or compileSelectorFamilyDirectorySync`,
    ];
  }
  return [];
}

// Inspect syntax so a renamed import or a comment cannot satisfy the check.
export function executionBoundaryViolations(file: string, text: string): string[] {
  const path = file.replaceAll("\\", "/").replace(/^src\/searcher\//, "");
  // Keep all ~560 ordinary unit tests & regression scripts under src/searcher/test/ at 0 gates;
  // guard ONLY the two formal acceptance hosts (`protocol-acceptance-test.ts`, `protocol-acceptance-cli.ts`).
  if (path.startsWith("test/") && !GUARDED_ACCEPTANCE_HOSTS.has(path)) return [];
  const isGuardedAcceptanceHost = GUARDED_ACCEPTANCE_HOSTS.has(path);
  const channel = /-channel\.ts$/.test(path);
  const runtime = path.startsWith("runtime/") || path.startsWith("backrun/") ||
    path === "blockscan-at-block-cli.ts" || path === "live-dryrun-replay-cli.ts" ||
    path === "production-runtime.ts";
  const tradeCompilerOrTrigger =
    path === "runtime/backrun-victim-runtime.ts" ||
    path.startsWith("backrun/") ||
    /^runtime\/.*-trigger\.ts$/.test(path) ||
    path === "claim/claim-candidate-source.ts" ||
    path === "claim/claim-exit-planner.ts";
  const protocolCandidateModule = path.startsWith("claim/") || path.startsWith("venues/");
  const required: Record<string, string[]> = {
    "main.ts": ["createProductionRuntime"],
    "test/protocol-acceptance-test.ts": [
      "createProductionRuntime",
      "resolveHostSelectorScope",
      "resolveRequiredReadyTables",
      "materializeReadyCompanionTables",
      "validateReadyCompanionArtifactsContract",
    ],
    "venues/selector-native-sql-trial.ts": ["resolveExecutionLegOptimization"],
    "claim/claim-acceptance-gates.ts": ["assembleClaimExecutionPlan"],
    "runtime/live-blockscan-runtime.ts": [
      "createExecutionCore",
      "createExecutionLegAuthority",
      "evaluateVerifiedSettlement",
      "blockScan",
      "runFinalSimWithLowering",
    ],
    "production-runtime.ts": [
      "createExecutionCore",
      "assembleLiveBlockScanRuntime",
      "createBackrunVictimRuntime",
      "replayHistoricalStateStream",
    ],
    "backrun/state-stream-historical-replay.ts": [
      "BuilderBundleExecutor",
    ],
    "live-dryrun-replay-cli.ts": [
      "createProductionRuntime",
      "collectAndValidateReplayOverrides",
      "resolveRuntimeCodeRoot",
      "negotiateReleaseCliArgs",
      "evaluateReplayOrderflowEvidence",
      "loadReadyTouchBindingsWithContract",
      "buildValidatedReplayAnalysisReport",
      "executeReplayRecoveryPlan",
      "resolveHostSelectorScope",
    ],
    "live-run-victim-selector.ts": [
      "listReleaseStagingSpecs",
      "resolveReadyCompanionArtifacts",
      "computeReadyTableRegistryDigest",
    ],
    "sql-live-intake.ts": [
      "validateReadyCompanionArtifactsContract",
    ],
    "runtime/sql-ready-builder.ts": [
      "resolveReadyCompanionArtifacts",
      "resolveRequiredReadyTables",
      "validateReadyCompanionArtifactsContract",
      "computeReadyTableRegistryDigest",
    ],
    "runtime/live-snapshot-client.ts": [
      "resolveReadyCompanionArtifacts",
    ],
    "orderflow/orderflow-evidence.ts": [
      "validateReadyCompanionArtifactsContract",
    ],
    "blockscan-at-block-cli.ts": ["createExecutionCore", "blockScan", "maybeSubmitBlockScanAtomic"],
    "runtime/backrun-victim-runtime.ts": ["createSimulator", "openExecutionLegSession"],
    "backrun/backrun-route-compiler.ts": ["compileExecutionLeg"],
    "backrun/victim-evaluator.ts": [
      "settleVerifiedExecution",
      "runFinalSimWithLowering",
      "createSolverSearchSession",
      "simulateBatch",
    ],
    "claim/claim-candidate-source.ts": [
      "runFinalSimWithLowering",
      "settleVerifiedExecution",
      "buildSettledEvaluatedWave",
      "buildSettledBundleSubmission",
    ],
    "claim/claim-exit-planner.ts": ["compileExecutionLeg"],
    "execution/execution-settlement.ts": ["planExecutionPayment"],
    "execution/solver-search-session.ts": [
      "coarseAmounts",
      "selectRefinementBatch",
      "deduplicateSolverBatchItems",
    ],
    "execution/execution-core.ts": [
      "createBlockScanLiveAmountSelectorFactory",
      "executionSimulationOptions",
      "createExecutionLegSessionHandle",
      "settleVerifiedExecution",
      "createSolverSearchSession",
    ],
    "sql-live-selected-authority.ts": ["resolveExecutionLegOptimization"],
    "sql-startup-price-input.ts": ["resolveExecutionLegOptimization"],
    "simulator/eth-simulate-v1.ts": ["deduplicateSolverBatchItems", "solverBatchExecutionDedupKey"],
    "simulator/blockscan-sim-amount-selector.ts": ["simulateBatch"],
    "simulator/sim-amount-selector.ts": ["searchSimAmounts"],
    "execution/backrun-targets.ts": ["settleVerifiedExecution", "paymentSigningParams", "buildSignedBackrunTx"],
    "runtime/builder-state-stream-trigger.ts": ["backrunSigningState", "recordStateStreamAddress", "recordHeadObserved"],
    "runtime/public-mempool-backrun-trigger.ts": ["backrunSigningState", "recordHeadObserved", "createOrderflowObserver"],
    "runtime/mev-blocker-backrun-trigger.ts": ["backrunSigningState", "recordHeadObserved", "createOrderflowObserver"],
    "orderflow/orderflow-observer.ts": ["recordTxEvent"],
    "solver/solver.ts": ["multipleAmounts", "refineAmountBatches"],
    "execution/builder-bundle-channel.ts": ["signBackrunTarget", "backrunTargets"],
    "execution/mev-blocker-channel.ts": ["signBackrunTarget", "backrunTargets"],
    "execution/servo-channel.ts": ["signBackrunTarget", "backrunTargets"],
    "execution/mev-share-channel.ts": ["signBackrunTarget", "backrunTargets"],
    "execution/bundle-router.ts": ["paymentSigningParams"],
  };
  const requiredSpreads: Record<string, string[]> = {
    "runtime/live-blockscan-runtime.ts": ["loop", "atomic"],
    "blockscan-at-block-cli.ts": ["loop", "atomic"],
    "runtime/backrun-victim-runtime.ts": ["backrun"],
  };
  const forbidden = new Set(["computeSubmissionFees", "planWethPayment", "selectOptimalWethBribeMode",
    "buildWethProfitGuardCalldata", "buildOptimalWethSweepCalldata", "signTransaction"]);
  if (path !== "execution/execution-settlement.ts") {
    forbidden.add("planExecutionPayment");
  }
  if (path !== "execution/backrun-targets.ts") {
    forbidden.add("buildSignedBackrunTx");
  }
  if (!EXECUTION_LEG_BRAND_ALLOWED_FILES.has(path)) {
    forbidden.add("brandExecutionLegSession");
    forbidden.add("brandCompiledExecutionLeg");
  }
  if (channel || runtime) {
    forbidden.add("createBlockScanLiveAmountSelectorFactory");
    forbidden.add("paymentSigningParams");
    forbidden.add("cappedBribeWei");
  }
  if (path === "main.ts" || path === "live-dryrun-replay-cli.ts" || isGuardedAcceptanceHost) {
    forbidden.add("assembleLiveBlockScanRuntime");
  }
  if (path === "main.ts") {
    forbidden.add("ObservedOrderflowJournal");
  }
  if (path === "live-dryrun-replay-cli.ts") {
    forbidden.add("extractStateStreamVisibilityHint");
    forbidden.add("queryOrderflowWindow");
    forbidden.add("BuilderBundleExecutor");
  }
  if (tradeCompilerOrTrigger) {
    forbidden.add("openStageBProbeSession");
    forbidden.add("startupPriceSessions");
    forbidden.add("compileSqlTrialLegs");
    forbidden.add("compileSqlTrialLegsForPurpose");
    forbidden.add("DIRECT_SOURCE_EXACT_CLEAR_OPTIMIZATION");
    forbidden.add("buildRuntimeAmountLeg");
  }
  if (path.startsWith("backrun/")) {
    // Phase E: ANY strategy evaluator or helper under backrun/ (including new files)
    // must use shared `SolverSearchSession` / `ExecutionCore.openSolverSearchSession`,
    // never raw amount/batch/search primitives directly.
    forbidden.add("coarseAmounts");
    forbidden.add("selectRefinementBatch");
    forbidden.add("deduplicateSolverBatchItems");
    forbidden.add("searchSimAmounts");
  }
  if (protocolCandidateModule) {
    // Phase E2: protocol/family modules (`claim/*`, `venues/*`) may NEVER hold direct broadcast/submission authority.
    forbidden.add("BundleRouter");
    forbidden.add("DryRunBundleRouter");
    forbidden.add("createBundleRouter");
    forbidden.add("BuilderBundleExecutor");
    forbidden.add("MevBlockerChannel");
    forbidden.add("ServoExecutor");
    forbidden.add("ServoChannel");
    forbidden.add("MevShareExecutor");
    forbidden.add("MevShareChannel");
    forbidden.add("submit");
  }
  const checkOptFlagLiterals = !OPTIMIZATION_POLICY_ALLOWED_FILES.has(path);
  const mayHaveOptFlagLiteral = checkOptFlagLiterals && [...OPTIMIZATION_POLICY_FLAG_PROPS].some(p => text.includes(p));
  const checkClaimImportBoundary = path === "claim/claim-rule4-causal-replay.ts";
  const checkClaimRootBoundary = !CLAIM_ROOT_ADAPTER_ALLOWED_FILES.has(path) && text.includes("runtime-claim-exit-flow");
  const checkTrialPurposeCalls =
    UNIFIED_COMPILER_FORBIDDEN_LEGACY_FILES.has(path) ||
    text.includes("compileSqlTrialLegs") ||
    text.includes("compileSqlTrialLegsForPurpose") ||
    text.includes("compileProductionCandidateLegs") ||
    text.includes("compileProductionDirectCandidateLegsSync") ||
    text.includes("selector-native-sql-trial") ||
    text.includes("resolveExecutionLegOptimization");
  const isProtectedLive = isProtectedLivePath(path);
  const isTriggerFile = /^runtime\/.*-trigger\.ts$/.test(path);
  const isReplayWrapperGuarded = REPLAY_WRAPPER_GUARDED_FILES.has(path);
  const isAddressCoverageLib = path === "analyze-address-live-coverage.ts";
  if (!required[path] && !runtime && !channel && !tradeCompilerOrTrigger && !protocolCandidateModule && !isGuardedAcceptanceHost && !mayHaveOptFlagLiteral &&
      !checkClaimImportBoundary && !checkClaimRootBoundary && !checkTrialPurposeCalls &&
      !isProtectedLive && !isTriggerFile && !isReplayWrapperGuarded && !isAddressCoverageLib &&
      ![...forbidden].some(name => text.includes(name))) return [];
  const tree = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const requiredProps: Record<string, string[]> = {
    "main.ts": ["sharedOrderflowJournal"],
    "runtime/public-mempool-backrun-trigger.ts": ["sharedOrderflowJournal"],
    "runtime/backrun-victim-runtime.ts": ["openSolverSearchSession"],
  };
  const requiredCallProps: Record<string, Record<string, string[]>> = {
    "main.ts": {
      startPublicMempoolBackrunTrigger: ["sharedOrderflowJournal", "ensureBackrunRuntime"],
    },
    "runtime/public-mempool-backrun-trigger.ts": {
      startBuilderStateStreamTrigger: ["sharedOrderflowJournal"],
      startMevBlockerBackrunTrigger: ["sharedOrderflowJournal"],
    },
  };
  const failures = new Set<string>();
  if (isProtectedLive && LIVE_FORBIDDEN_OFFLINE_FILENAME_RE.test(path)) {
    failures.add(
      `[live-no-offline-analysis] ${path}: offline replay/postmortem/gap-report file is forbidden inside Live directories`,
    );
  }
  const orderflowObserverVars = new Set<string>();
  const orderflowObservedFnVars = new Set<string>();
  if (isTriggerFile) {
    const collectObserverBindings = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer)) {
        const expr = node.initializer.expression;
        const callee = ts.isIdentifier(expr)
          ? expr.text
          : ts.isPropertyAccessExpression(expr)
            ? expr.name.text
            : "";
        if (callee === "createOrderflowObserver") {
          if (ts.isIdentifier(node.name)) {
            orderflowObserverVars.add(node.name.text);
          } else if (ts.isObjectBindingPattern(node.name)) {
            for (const el of node.name.elements) {
              const orig = el.propertyName
                ? (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName) ? el.propertyName.text : "")
                : (ts.isIdentifier(el.name) ? el.name.text : "");
              if (orig === "onOrderflowObserved" && ts.isIdentifier(el.name)) {
                orderflowObservedFnVars.add(el.name.text);
              }
            }
          }
        }
      }
      ts.forEachChild(node, collectObserverBindings);
    };
    collectObserverBindings(tree);
  }
  const aliasedLegacyTrialSymbols = new Set<string>(LEGACY_TRIAL_COMPILER_SYMBOLS);
  const aliasedProductionCompilerSymbols = new Set<string>(PRODUCTION_COMPILER_SYMBOLS);
  const forbidLegacyTrialInThisHost = UNIFIED_COMPILER_FORBIDDEN_LEGACY_FILES.has(path);
  const reject = (name: string) => failures.add(`${path} bypasses shared execution via ${name}`);
  const checkImportSpecifier = (specifier: string) => {
    const normalizedSpec = specifier.replaceAll("\\", "/");
    if (isProtectedLive && LIVE_FORBIDDEN_OFFLINE_IMPORT_RE.test(normalizedSpec)) {
      failures.add(
        `[live-no-offline-analysis] ${path}: Live module must not import offline analysis module "${specifier}"`,
      );
    }
    if (
      forbidLegacyTrialInThisHost &&
      /(?:^|\/)selector-native-sql-trial(?:\.(?:js|ts|mts|mjs|cjs))?$/.test(normalizedSpec)
    ) {
      failures.add(
        `${path} imports legacy "${specifier}" directly; delegate to execution/production-leg-compiler.ts`,
      );
    }
    if (checkClaimImportBoundary) {
      if (
        /(?:^|\/)(?:rule4-causal-precision-replay|quoted-edge-funnel-gate|protocol-acceptance-test)(?:\.(?:js|ts|mjs))?$/.test(
          normalizedSpec,
        )
      ) {
        failures.add(
          `${path} must not import ordinary replay/acceptance module "${specifier}"; use witness-replay/rule43-candidate-sampler.js`,
        );
      }
    }
    if (!isGuardedAcceptanceHost) return;
    if (!specifier.startsWith(".")) return;
    const isSiblingInTestDir = normalizedSpec.startsWith("./") || normalizedSpec.includes("/test/");
    if (!isSiblingInTestDir) return;
    const isAllowedSelfOrTestEntry =
      normalizedSpec === "./protocol-acceptance-test.js" ||
      normalizedSpec === "./protocol-acceptance-test.ts";
    if (!isAllowedSelfOrTestEntry) {
      failures.add(
        `${path} imports unguarded test helper "${specifier}"; formal acceptance hosts may not launder logic through unguarded test/* helpers`,
      );
    }
  };
  const findObjectProp = (arg: ts.Expression | undefined, prop: string): ts.ObjectLiteralElementLike | undefined => {
    if (!arg || !ts.isObjectLiteralExpression(arg)) return undefined;
    for (const p of arg.properties) {
      if (ts.isPropertyAssignment(p)) {
        const name = ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : "";
        if (name === prop) return p;
      } else if (ts.isShorthandPropertyAssignment(p) && p.name.text === prop) {
        return p;
      }
    }
    return undefined;
  };
  const objectHasProp = (arg: ts.Expression | undefined, prop: string): boolean => findObjectProp(arg, prop) !== undefined;
  const isUndefinedExpr = (expr: ts.Expression): boolean =>
    (ts.isIdentifier(expr) && expr.text === "undefined") ||
    ts.isVoidExpression(expr);

  // Build intra-file reachability index so dead/unreferenced top-level functions (e.g.
  // `function detached() { return createProductionRuntime({}); }`) can NEVER satisfy
  // `required[path]`, while exported declarations, top-level executable statements, and
  // any helper transitively referenced by them are genuinely reachable.
  const hasExportModifier = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) && Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
  const topLevelHelpers = new Map<string, ts.Node>();
  const topLevelFunctionDecls = new Map<string, ts.FunctionDeclaration>();
  const entryRoots: ts.Node[] = [];

  for (const stmt of tree.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      topLevelFunctionDecls.set(stmt.name.text, stmt);
      if (hasExportModifier(stmt)) {
        entryRoots.push(stmt);
      } else {
        topLevelHelpers.set(stmt.name.text, stmt);
      }
      continue;
    }
    if (ts.isClassDeclaration(stmt) && stmt.name) {
      if (hasExportModifier(stmt)) entryRoots.push(stmt);
      else topLevelHelpers.set(stmt.name.text, stmt);
      continue;
    }
    if (ts.isVariableStatement(stmt)) {
      if (hasExportModifier(stmt)) {
        entryRoots.push(stmt);
      } else {
        for (const decl of stmt.declarationList.declarations) {
          const isLazyFn =
            decl.initializer &&
            (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer));
          if (ts.isIdentifier(decl.name) && isLazyFn && decl.initializer) {
            topLevelHelpers.set(decl.name.text, decl.initializer);
          } else {
            entryRoots.push(decl);
          }
        }
      }
      continue;
    }
    if (ts.isImportDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt) || ts.isInterfaceDeclaration(stmt)) {
      continue;
    }
    entryRoots.push(stmt);
  }

  const collectReachableSymbols = (roots: readonly ts.Node[], excludeHelpers?: ReadonlySet<string>) => {
    const visitedNodes = new Set<ts.Node>();
    const queue: ts.Node[] = [...roots];
    const used = new Set<string>();
    const spreads = new Set<string>();
    const propNames = new Set<string>();

    const walk = (node: ts.Node) => {
      if (ts.isSpreadAssignment(node) && ts.isPropertyAccessExpression(node.expression)) {
        spreads.add(node.expression.name.text);
      }
      if (ts.isPropertyAssignment(node)) {
        const propName = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : "";
        if (propName) propNames.add(propName);
      }
      if (ts.isShorthandPropertyAssignment(node)) {
        propNames.add(node.name.text);
      }
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const expr = node.expression;
        const name = ts.isIdentifier(expr) ? expr.text : ts.isPropertyAccessExpression(expr) ? expr.name.text :
          ts.isElementAccessExpression(expr) && ts.isStringLiteral(expr.argumentExpression) ? expr.argumentExpression.text : "";
        if (name) used.add(name);
      }
      if (ts.isIdentifier(node)) {
        if (!excludeHelpers?.has(node.text)) {
          const helper = topLevelHelpers.get(node.text);
          if (helper && !visitedNodes.has(helper)) {
            const parent = node.parent;
            const isPropertyKey =
              (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
              (ts.isPropertyAssignment(parent) && parent.name === node) ||
              (ts.isFunctionDeclaration(parent) && parent.name === node) ||
              (ts.isClassDeclaration(parent) && parent.name === node);
            if (!isPropertyKey) {
              queue.push(helper);
            }
          }
        }
      }
      ts.forEachChild(node, walk);
    };

    while (queue.length > 0) {
      const root = queue.shift()!;
      if (visitedNodes.has(root)) continue;
      visitedNodes.add(root);
      walk(root);
    }
    return { used, spreads, propNames };
  };

  // Global AST pass for forbidden symbols, imports, hand-assembled optimizations, and call-site contracts.
  function visitAll(node: ts.Node) {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      checkImportSpecifier(node.moduleSpecifier.text);
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteralLike(node.arguments[0]!)
    ) {
      checkImportSpecifier(node.arguments[0]!.text);
    }
    if (ts.isPropertyAssignment(node)) {
      const propName = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : "";
      if (checkOptFlagLiterals && OPTIMIZATION_POLICY_FLAG_PROPS.has(propName)) {
        failures.add(`${path} hand-assembles execution optimization flag ${propName} outside execution-leg-policy.ts`);
      }
      if (
        checkClaimRootBoundary &&
        propName === "adapterId" &&
        ts.isStringLiteralLike(node.initializer) &&
        node.initializer.text === "runtime-claim-exit-flow"
      ) {
        failures.add(`${path} hand-constructs runtime-claim-exit-flow root; delegate to assembleClaimExecutionPlan`);
      }
      if (isTriggerFile && propName === "onOrderflowObserved") {
        const init = node.initializer;
        const isInlineFn = ts.isArrowFunction(init) || ts.isFunctionExpression(init);
        const isBoundObserverProp =
          ts.isPropertyAccessExpression(init) &&
          init.name.text === "onOrderflowObserved" &&
          ((ts.isIdentifier(init.expression) && orderflowObserverVars.has(init.expression.text)) ||
            (ts.isCallExpression(init.expression) &&
              ts.isIdentifier(init.expression.expression) &&
              init.expression.expression.text === "createOrderflowObserver"));
        const isBoundFnIdent = ts.isIdentifier(init) && orderflowObservedFnVars.has(init.text);
        if (isInlineFn || (!isBoundObserverProp && !isBoundFnIdent)) {
          failures.add(
            `[orderflow-observer-single-sink] ${path}: onOrderflowObserved must bind directly to createOrderflowObserver(...) (inline callbacks and custom sinks are forbidden)`,
          );
        }
      }
    }
    if (ts.isShorthandPropertyAssignment(node) && isTriggerFile && node.name.text === "onOrderflowObserved") {
      if (!orderflowObservedFnVars.has("onOrderflowObserved")) {
        failures.add(
          `[orderflow-observer-single-sink] ${path}: shorthand onOrderflowObserved must be destructured from createOrderflowObserver(...)`,
        );
      }
    }
    if (
      isTriggerFile &&
      ts.isMethodDeclaration(node) &&
      (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) &&
      node.name.text === "onOrderflowObserved"
    ) {
      failures.add(
        `[orderflow-observer-single-sink] ${path}: object method shorthand onOrderflowObserved(...) is forbidden; bind createOrderflowObserver(...)`,
      );
    }
    if (
      isTriggerFile &&
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "recordTxEvent"
    ) {
      failures.add(
        `[orderflow-observer-single-sink] ${path}: direct recordTxEvent(...) bypasses VictimFlightRecorder; route through createOrderflowObserver(...)`,
      );
    }
    if (isProtectedLive && ts.isStringLiteralLike(node) && LIVE_FORBIDDEN_TRACE_RPC_LITERALS.has(node.text)) {
      failures.add(
        `[live-no-offline-analysis] ${path}: Live module must not invoke or embed trace RPC literal "${node.text}"`,
      );
    }
    if (isReplayWrapperGuarded) {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
        const varName = node.name.text;
        if (REPLAY_FORBIDDEN_WRAPPER_VAR_NAME_RE.test(varName)) {
          failures.add(
            `[replay-no-hardcoded-protocol-wrappers] ${path}: hardcoded protocol wrapper/selector table "${varName}" is forbidden; consume FamilyCallFoldingPolicy`,
          );
        }
        const checkHexCollection = (arr: ts.ArrayLiteralExpression) => {
          let shortPrefixHits = 0;
          let sel4Hits = 0;
          for (const el of arr.elements) {
            if (!ts.isStringLiteralLike(el)) continue;
            const val = el.text.trim();
            if (/^0x[0-9a-fA-F]{4,7}$/.test(val) || /^0x[0-9a-fA-F]{9,38}$/.test(val)) {
              shortPrefixHits++;
            } else if (/^0x[0-9a-fA-F]{8}$/.test(val)) {
              sel4Hits++;
            }
          }
          if (shortPrefixHits >= 1) {
            failures.add(
              `[replay-no-hardcoded-protocol-wrappers] ${path}: hardcoded hex address prefix collection "${varName}" is forbidden; declare full wrapperTargets in family touched.json`,
            );
          }
          if (sel4Hits >= 2 && !REPLAY_ALLOWED_UNIVERSAL_SELECTOR_SETS.has(varName)) {
            failures.add(
              `[replay-no-hardcoded-protocol-wrappers] ${path}: hardcoded protocol selector allowlist "${varName}" is forbidden; consume FamilyCallFoldingPolicy`,
            );
          }
        };
        if (node.initializer) {
          let initExpr: ts.Expression = node.initializer;
          while (ts.isAsExpression(initExpr) || ts.isSatisfiesExpression(initExpr) || ts.isParenthesizedExpression(initExpr)) {
            initExpr = initExpr.expression;
          }
          if (ts.isArrayLiteralExpression(initExpr)) {
            checkHexCollection(initExpr);
          } else if (
            ts.isNewExpression(initExpr) &&
            ts.isIdentifier(initExpr.expression) &&
            initExpr.expression.text === "Set" &&
            initExpr.arguments &&
            initExpr.arguments[0] &&
            ts.isArrayLiteralExpression(initExpr.arguments[0])
          ) {
            checkHexCollection(initExpr.arguments[0]);
          }
        }
      }
      if (ts.isStringLiteralLike(node)) {
        const lower = node.text.trim().toLowerCase();
        if (REPLAY_FORBIDDEN_HARDCODED_PROTOCOL_HEX_LITERALS.has(lower)) {
          failures.add(
            `[replay-no-hardcoded-protocol-wrappers] ${path}: hardcoded protocol wrapper/selector literal "${lower}" is forbidden; read from FamilyCallFoldingPolicy`,
          );
        }
      }
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "startsWith" &&
        node.arguments.length >= 1 &&
        ts.isStringLiteralLike(node.arguments[0]!) &&
        /^0x[0-9a-fA-F]{4,38}$/.test(node.arguments[0]!.text)
      ) {
        failures.add(
          `[replay-no-hardcoded-protocol-wrappers] ${path}: prefix matching startsWith("${node.arguments[0]!.text}") is forbidden; match full addresses via FamilyCallFoldingPolicy`,
        );
      }
    }
    if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
      const name = (node.propertyName ?? node.name).text;
      const localName = node.name.text;
      const compatibilityExport = ts.isExportSpecifier(node) &&
        path === "runtime/live-blockscan-runtime.ts" && name === "createBlockScanLiveAmountSelectorFactory";
      if (forbidden.has(name) && !compatibilityExport) reject(name);
      if (LEGACY_TRIAL_COMPILER_SYMBOLS.has(name)) {
        if (forbidLegacyTrialInThisHost) {
          failures.add(`${path} references legacy ${name}; use production-leg-compiler.ts`);
        }
        if (ts.isImportSpecifier(node)) aliasedLegacyTrialSymbols.add(localName);
      }
      if (PRODUCTION_COMPILER_SYMBOLS.has(name) && ts.isImportSpecifier(node)) {
        aliasedProductionCompilerSymbols.add(localName);
      }
    }
    // Catch destructured/aliased forbidden payment or settlement symbols (e.g. `const { planExecutionPayment: fn } = ...`).
    if (ts.isBindingElement(node)) {
      const orig = node.propertyName
        ? (ts.isIdentifier(node.propertyName) || ts.isStringLiteral(node.propertyName) ? node.propertyName.text : "")
        : (ts.isIdentifier(node.name) ? node.name.text : "");
      if (orig && forbidden.has(orig)) reject(orig);
      if (orig && LEGACY_TRIAL_COMPILER_SYMBOLS.has(orig)) {
        if (forbidLegacyTrialInThisHost) {
          failures.add(`${path} binds legacy ${orig}; use production-leg-compiler.ts`);
        }
        if (ts.isIdentifier(node.name)) aliasedLegacyTrialSymbols.add(node.name.text);
      }
      if (orig && PRODUCTION_COMPILER_SYMBOLS.has(orig) && ts.isIdentifier(node.name)) {
        aliasedProductionCompilerSymbols.add(node.name.text);
      }
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const initName = ts.isIdentifier(node.initializer)
        ? node.initializer.text
        : ts.isPropertyAccessExpression(node.initializer)
          ? node.initializer.name.text
          : "";
      if (initName && aliasedLegacyTrialSymbols.has(initName)) {
        if (forbidLegacyTrialInThisHost) {
          failures.add(`${path} aliases legacy ${initName}; use production-leg-compiler.ts`);
        }
        aliasedLegacyTrialSymbols.add(node.name.text);
      }
      if (initName && aliasedProductionCompilerSymbols.has(initName)) {
        aliasedProductionCompilerSymbols.add(node.name.text);
      }
    }
    // Catch namespace property aliasing of forbidden payment or settlement symbols (e.g. `const f = fees.planExecutionPayment`).
    if (ts.isPropertyAccessExpression(node)) {
      const prop = node.name.text;
      if (forbidden.has(prop) && prop !== "submit") reject(prop);
      if (forbidLegacyTrialInThisHost && LEGACY_TRIAL_COMPILER_SYMBOLS.has(prop)) {
        failures.add(`${path} accesses legacy ${prop}; use production-leg-compiler.ts`);
      }
    }
    if (ts.isStringLiteral(node) && path === "execution/backrun-targets.ts" && node.text === "claim:") {
      failures.add(`${path} branches on protocol-specific literal "claim:" instead of opaque replacementGroupKey`);
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const expr = node.expression;
      const name = ts.isIdentifier(expr) ? expr.text : ts.isPropertyAccessExpression(expr) ? expr.name.text :
        ts.isElementAccessExpression(expr) && ts.isStringLiteral(expr.argumentExpression) ? expr.argumentExpression.text : "";
      if (forbidden.has(name) || ((runtime || channel) && name === "EthSimulateV1Simulator")) reject(name);
      if (ts.isCallExpression(node)) {
        const callMap = Object.hasOwn(requiredCallProps, path) ? requiredCallProps[path] : undefined;
        const expectedProps = callMap && Object.hasOwn(callMap, name) ? callMap[name] : undefined;
        if (expectedProps) {
          for (const prop of expectedProps) {
            if (!objectHasProp(node.arguments[0], prop)) {
              failures.add(`${path} calls ${name} without required shared wiring property ${prop}`);
            }
          }
        }
        const isAliasedLegacyPurpose = name === "compileSqlTrialLegsForPurpose" ||
          (aliasedLegacyTrialSymbols.has(name) && name !== "compileSqlTrialLegs");
        if (forbidLegacyTrialInThisHost && aliasedLegacyTrialSymbols.has(name)) {
          failures.add(`${path} calls forbidden legacy ${name}; use compileProductionCandidateLegs / compileProductionDirectCandidateLegsSync`);
        }
        if (isAliasedLegacyPurpose) {
          const arg0 = node.arguments[0];
          const arg1 = node.arguments[1];
          if (!arg0 || isUndefinedExpr(arg0)) {
            failures.add(`${path} passes undefined purpose to ${name}`);
          } else if (ts.isStringLiteralLike(arg0) && !VALID_EXECUTION_LEG_PURPOSE_LITERALS.has(arg0.text)) {
            failures.add(`${path} passes unknown purpose "${arg0.text}" to ${name}`);
          }
          if (arg1 && ts.isObjectLiteralExpression(arg1)) {
            for (const p of arg1.properties) {
              const pName = ts.isPropertyAssignment(p)
                ? (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : "")
                : ts.isShorthandPropertyAssignment(p) ? p.name.text : "";
              if (pName && FORBIDDEN_CALLER_EXEMPTION_PROPS.has(pName)) {
                failures.add(`${path} passes forbidden caller exemption switch "${pName}" to ${name}`);
              }
            }
          }
        }
        if (
          aliasedLegacyTrialSymbols.has(name) ||
          aliasedProductionCompilerSymbols.has(name) ||
          name === "resolveExecutionLegOptimization"
        ) {
          const arg0 = node.arguments[0];
          if (forbidLegacyTrialInThisHost && aliasedProductionCompilerSymbols.has(name) && (!arg0 || !ts.isObjectLiteralExpression(arg0))) {
            failures.add(`${path} calls ${name} without explicit options literal specifying centralized purpose`);
          }
          if (arg0 && ts.isObjectLiteralExpression(arg0)) {
            for (const p of arg0.properties) {
              const pName = ts.isPropertyAssignment(p)
                ? (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : "")
                : ts.isShorthandPropertyAssignment(p) ? p.name.text : "";
              if (pName && FORBIDDEN_CALLER_EXEMPTION_PROPS.has(pName)) {
                failures.add(`${path} passes forbidden caller exemption switch "${pName}" to ${name}`);
              }
              if (pName === "liveOptimization") {
                if (
                  ts.isPropertyAssignment(p) && isUndefinedExpr(p.initializer)
                ) {
                  failures.add(`${path} passes liveOptimization: undefined to ${name}`);
                } else if (aliasedProductionCompilerSymbols.has(name)) {
                  failures.add(`${path} passes hand-wired liveOptimization to ${name}; use centralized purpose`);
                }
              }
              if (pName === "purpose" && ts.isPropertyAssignment(p)) {
                if (isUndefinedExpr(p.initializer)) {
                  failures.add(`${path} passes purpose: undefined to ${name}`);
                } else if (
                  ts.isStringLiteralLike(p.initializer) &&
                  !VALID_EXECUTION_LEG_PURPOSE_LITERALS.has(p.initializer.text)
                ) {
                  failures.add(`${path} passes unknown purpose "${p.initializer.text}" to ${name}`);
                }
              }
            }
            const isCompilerCall = aliasedLegacyTrialSymbols.has(name) || aliasedProductionCompilerSymbols.has(name);
            if (isCompilerCall && path === "test/protocol-acceptance-test.ts") {
              const purposeProp = findObjectProp(arg0, "purpose");
              const liveOptProp = findObjectProp(arg0, "liveOptimization");
              if (liveOptProp) {
                failures.add(`${path} must pass purpose: "acceptance-program-verify" to ${name} instead of hand-wired liveOptimization`);
              }
              if (
                !purposeProp ||
                !ts.isPropertyAssignment(purposeProp) ||
                !ts.isStringLiteralLike(purposeProp.initializer) ||
                purposeProp.initializer.text !== "acceptance-program-verify"
              ) {
                failures.add(`${path} calls ${name} without required purpose: "acceptance-program-verify"`);
              }
            }
            if (
              isCompilerCall &&
              (path === "quoted-edge-funnel-gate.ts" || path === "rule4-causal-precision-replay.ts")
            ) {
              const purposeProp = findObjectProp(arg0, "purpose");
              if (
                !purposeProp ||
                !ts.isPropertyAssignment(purposeProp) ||
                !ts.isStringLiteralLike(purposeProp.initializer) ||
                purposeProp.initializer.text !== "quote-probe"
              ) {
                failures.add(`${path} calls ${name} without required purpose: "quote-probe"`);
              }
            }
          }
        }
      }
    }
    ts.forEachChild(node, visitAll);
  }
  visitAll(tree);

  const requiredAlternatives: Record<string, Record<string, readonly string[]>> = {
    "sql-live-selected-authority.ts": {
      resolveExecutionLegOptimization: [
        "resolveExecutionLegOptimization",
        "resolvePrevalidatedExecutionLegOptimization",
      ],
    },
  };
  const reachable = collectReachableSymbols(entryRoots);
  for (const name of required[path] ?? []) {
    const alts = requiredAlternatives[path]?.[name] ?? [name];
    if (!alts.some((alt) => reachable.used.has(alt))) {
      failures.add(`${path} missing shared execution call ${name}`);
    }
  }
  for (const name of requiredSpreads[path] ?? []) {
    if (!reachable.spreads.has(name)) failures.add(`${path} missing shared execution settings ${name}`);
  }
  for (const name of requiredProps[path] ?? []) {
    if (!reachable.propNames.has(name)) failures.add(`${path} missing required shared wiring property ${name}`);
  }

  // Per-entrypoint Evidence check on live-dryrun-replay-cli.ts: disconnecting single-tx
  // Evidence inside `main` while batch `runBatchTxReplayMode` keeps it MUST be caught!
  if (path === "live-dryrun-replay-cli.ts") {
    const batchFn = topLevelFunctionDecls.get("runBatchTxReplayMode");
    const mainFn = topLevelFunctionDecls.get("main");
    if (batchFn) {
      const batchCalls = collectReachableSymbols([batchFn]).used;
      if (!batchCalls.has("evaluateReplayOrderflowEvidence")) {
        failures.add(`${path} batch replay entrypoint runBatchTxReplayMode missing evaluateReplayOrderflowEvidence`);
      }
    }
    if (mainFn) {
      // Exclude batch replay entrypoint so batch Evidence can NEVER mask a disconnected single-tx Evidence path!
      const mainCalls = collectReachableSymbols([mainFn], new Set(["runBatchTxReplayMode"])).used;
      if (
        !mainCalls.has("evaluateReplayOrderflowEvidence") &&
        !mainCalls.has("evaluateSingleTxReplayOrderflowEvidence")
      ) {
        failures.add(`${path} single-tx replay entrypoint main missing evaluateReplayOrderflowEvidence`);
      }
    }
  }

  // Permanent drift-prevention gates:
  //  - [trigger-eval-terminal-recording]: every runtime/*-trigger.ts calling `.evaluate(` MUST record terminal outcomes.
  //  - [gap-no-source-derived-strategy]: live-run-gap-report.ts MUST NOT derive BLOCKSCAN/BACKRUN from source tags or invoke block-trace RPCs directly.
  //  - [no-parallel-address-cli]: analyze-address-live-coverage.ts is a library only, never a standalone `process.argv` CLI bypassing searcher:replay-live.
  if (isTriggerFile) {
    let callsEvaluate = false;
    let recordsEvalOutcome = false;
    const scanTrigger = (n: ts.Node) => {
      if (ts.isCallExpression(n)) {
        const callee = ts.isIdentifier(n.expression)
          ? n.expression.text
          : ts.isPropertyAccessExpression(n.expression)
            ? n.expression.name.text
            : "";
        if (callee === "evaluate") callsEvaluate = true;
        if (/^(?:recordVictimEvaluation|recordEvaluation|recordEvaluationResult|recordVictimOutcome)$/.test(callee)) {
          recordsEvalOutcome = true;
        }
      }
      ts.forEachChild(n, scanTrigger);
    };
    scanTrigger(tree);
    if (callsEvaluate && !recordsEvalOutcome) {
      failures.add(
        `[trigger-eval-terminal-recording] ${path}: calls evaluate() without recording terminal outcome into VictimFlightRecorder`,
      );
    }
  }
  if (path === "live-run-gap-report.ts") {
    const scanGap = (n: ts.Node) => {
      if (
        ts.isConditionalExpression(n) &&
        /(?:backrunTriggerSources|subTags|unlinkedSources)/.test(n.condition.getText(tree)) &&
        /["']BACKRUN["']/.test(n.whenTrue.getText(tree)) &&
        /["']BLOCKSCAN["']/.test(n.whenFalse.getText(tree))
      ) {
        failures.add(
          `[gap-no-source-derived-strategy] ${path}: must not derive BACKRUN/BLOCKSCAN strategyKind from trigger source tags; consume canonical competitor-triage.ts classification`,
        );
      }
      if (
        ts.isCallExpression(n) &&
        n.arguments.some(
          (arg) =>
            ts.isStringLiteralLike(arg) &&
            (arg.text === "debug_traceBlockByNumber" ||
              arg.text === "trace_block" ||
              arg.text === "trace_replayBlockTransactions"),
        )
      ) {
        failures.add(
          `[gap-no-source-derived-strategy] ${path}: must not directly invoke block-trace RPCs; delegate block scanning to competitor-triage.ts`,
        );
      }
      ts.forEachChild(n, scanGap);
    };
    scanGap(tree);
  }
  if (isAddressCoverageLib) {
    const scanAddrCli = (n: ts.Node) => {
      if (ts.isIfStatement(n) && /process\.argv/.test(n.expression.getText(tree))) {
        let callsMain = false;
        const findMain = (sub: ts.Node) => {
          if (ts.isCallExpression(sub)) {
            const callee = ts.isIdentifier(sub.expression)
              ? sub.expression.text
              : ts.isPropertyAccessExpression(sub.expression)
                ? sub.expression.name.text
                : "";
            if (callee === "main") callsMain = true;
          }
          ts.forEachChild(sub, findMain);
        };
        findMain(n.thenStatement);
        if (callsMain) {
          failures.add(
            `[no-parallel-address-cli] ${path}: standalone executable CLI bypassing searcher:replay-live is forbidden; expose library helpers only`,
          );
        }
      }
      ts.forEachChild(n, scanAddrCli);
    };
    scanAddrCli(tree);
  }

  return [...failures];
}

/**
 * Startup target-revert filter: one owner (production-startup-package.mjs). Any other non-test
 * source that hard-codes its own default, or passes a literal startupRevertFilter, bypasses the
 * shared Live/acceptance policy (root cause of acceptance/replay/Live drift).
 */
const STARTUP_REVERT_FILTER_OWNER = "listener/src/searcher/production-startup-package.mjs";
const STARTUP_REVERT_FILTER_LITERAL_RES: readonly RegExp[] = [
  /SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER\s*(?:\?\?=?|:)\s*["'][01]["']/,
  /startupRevertFilter\s*(?:\?\?=?|:)\s*["'][01]["']/,
  /STARTUP_REVERT_FILTER_DEFAULT\s*(?::\s*boolean\s*)?=\s*(?:true|false)\b/,
];
export function startupRevertFilterOwnerViolations(files: ReadonlyArray<{ readonly relFromRepo: string; readonly text: string }>): string[] {
  const out: string[] = [];
  for (const { relFromRepo, text } of files) {
    if (relFromRepo === STARTUP_REVERT_FILTER_OWNER) continue;
    // Only pure unit tests / fixtures are exempt: src/searcher/test/ also hosts the real acceptance entrypoints.
    if (/\.test\.(?:ts|mts|mjs|js)$/.test(relFromRepo) || /(?:^|\/)fixtures\//.test(relFromRepo)) continue;
    for (const re of STARTUP_REVERT_FILTER_LITERAL_RES) {
      if (re.test(text)) {
        out.push(`[startup-revert-filter-owner] ${relFromRepo}: must read the default from ${STARTUP_REVERT_FILTER_OWNER} (PRODUCTION_STARTUP_REVERT_FILTER / resolveStartupRevertFilterDefault) instead of a literal (${re.source})`);
        break;
      }
    }
  }
  return out;
}

const CALL_TREE_FOLDING_OWNER = "listener/src/searcher/venues/call-tree-pool-folding.ts";
const CALL_TREE_FOLDING_RESERVED_NAMES = new Set<string>([
  "resolveTransactionCallTreeFolding",
  "foldCallTreeWrappersAndSubcalls",
  "classifyWinnerPools",
  "filterSubsumedNestedConversionEdges",
  "extractFoldedDirectionalSwapLegs",
  "collectSubtreeHelpers",
  "findFirstDescendantKnownPool",
]);
const CALL_TREE_FOLDING_DECISION_CUES = new Set<string>([
  "isKnownPool",
  "knownCatalog",
  "knownCatalogAddresses",
  "catalogPoolStatus",
  "wrapperTargets",
  "statelessRouters",
  "isDeclaredWrapperOrStatelessRouter",
  "foldedToParent",
  "foldedToCanonical",
  "childrenByCanonical",
  "childHelpersByPool",
  "staticSubVaultToPool",
  "ancestorKnownPool",
  "parentPool",
  "foldingPolicy",
]);

function detectHandRolledCallTreeFoldingViolations(relFromRepo: string, text: string): string[] {
  if (
    !text.includes("calls") &&
    ![...CALL_TREE_FOLDING_RESERVED_NAMES].some((name) => text.includes(name))
  ) {
    return [];
  }
  const ast = ts.createSourceFile(relFromRepo, text, ts.ScriptTarget.Latest, true);
  const violations: string[] = [];
  const isFnLike = (n: ts.Node): n is ts.FunctionLikeDeclaration =>
    ts.isFunctionDeclaration(n) ||
    ts.isArrowFunction(n) ||
    ts.isFunctionExpression(n) ||
    ts.isMethodDeclaration(n);

  const resolveFnName = (fn: ts.FunctionLikeDeclaration): string => {
    if ((ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn)) && fn.name && ts.isIdentifier(fn.name)) {
      return fn.name.text;
    }
    if (ts.isMethodDeclaration(fn) && ts.isIdentifier(fn.name)) {
      return fn.name.text;
    }
    if (ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name)) {
      return fn.parent.name.text;
    }
    return "";
  };

  const inspectFnDirectBody = (fn: ts.FunctionLikeDeclaration): boolean => {
    if (!fn.body) return false;
    const fnName = resolveFnName(fn);
    let hasCallsTraversal = false;
    let hasFrameTargetTo = false;
    let hasMapSet = false;
    let hasDecisionCue = false;
    let hasSelfCall = false;
    let hasWhileLoop = false;
    const scanBody = (node: ts.Node): void => {
      if (node !== fn.body && isFnLike(node)) return;
      if (ts.isWhileStatement(node) || ts.isDoStatement(node)) {
        hasWhileLoop = true;
      }
      if (ts.isPropertyAccessExpression(node)) {
        if (node.name.text === "calls") hasCallsTraversal = true;
        if (node.name.text === "to") hasFrameTargetTo = true;
        if (CALL_TREE_FOLDING_DECISION_CUES.has(node.name.text)) hasDecisionCue = true;
      }
      if (ts.isCallExpression(node)) {
        if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "set") {
          hasMapSet = true;
        }
        if (fnName && ts.isIdentifier(node.expression) && node.expression.text === fnName) {
          hasSelfCall = true;
        }
      }
      if (ts.isIdentifier(node) && CALL_TREE_FOLDING_DECISION_CUES.has(node.text)) {
        hasDecisionCue = true;
      }
      ts.forEachChild(node, scanBody);
    };
    scanBody(fn.body);
    return hasCallsTraversal && hasFrameTargetTo && hasMapSet && hasDecisionCue && (hasSelfCall || hasWhileLoop);
  };

  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.body && node.name && CALL_TREE_FOLDING_RESERVED_NAMES.has(node.name.text)) {
      violations.push(
        `[shared-capability-owner:call-tree-folding] ${relFromRepo}: local ${node.name.text} implementation is forbidden; import from ${CALL_TREE_FOLDING_OWNER}`,
      );
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      CALL_TREE_FOLDING_RESERVED_NAMES.has(node.name.text) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      violations.push(
        `[shared-capability-owner:call-tree-folding] ${relFromRepo}: local ${node.name.text} implementation is forbidden; import from ${CALL_TREE_FOLDING_OWNER}`,
      );
    }
    if (isFnLike(node) && inspectFnDirectBody(node)) {
      violations.push(
        `[shared-capability-owner:call-tree-folding] ${relFromRepo}: hand-rolled call-tree-folding traversal; call resolveTransactionCallTreeFolding / extractFoldedDirectionalSwapLegs from ${CALL_TREE_FOLDING_OWNER}`,
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return violations;
}

const RUNTIME_HOP_FAILED_OWNER = "listener/rust-enumerator/src/r2_receipt_decode.rs";
const RUNTIME_HOP_FAILED_RECEIPT_CONSUMERS = new Set<string>([
  "listener/src/searcher/simulator/startup-prefix-program.ts",
  "listener/src/searcher/simulator/node-program-quote.ts",
  "listener/src/searcher/simulator/direct-revert-hop.ts",
  "listener/src/searcher/simulator/revert-hop.ts",
]);

function detectHandRolledRuntimeHopFailedDecoderViolations(relFromRepo: string, text: string): string[] {
  const isConsumer = RUNTIME_HOP_FAILED_RECEIPT_CONSUMERS.has(relFromRepo);
  if (
    !isConsumer &&
    !text.includes("parseError") &&
    !text.includes("0x219f5d17") &&
    !text.includes("FAILURE_SELECTOR")
  ) {
    return [];
  }
  const ast = ts.createSourceFile(relFromRepo, text, ts.ScriptTarget.Latest, true);
  let hasRuntimeHopFailedRef = false;
  let hasParseErrorCall = false;
  let hasFailureSelectorRef = false;
  let hasSubarrayCall = false;
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      if (node.text === "RuntimeHopFailed") hasRuntimeHopFailedRef = true;
      if (node.text === "FAILURE_SELECTOR") hasFailureSelectorRef = true;
    } else if (ts.isStringLiteralLike(node)) {
      if (node.text.includes("RuntimeHopFailed")) hasRuntimeHopFailedRef = true;
      if (node.text.toLowerCase().includes("0x219f5d17")) hasFailureSelectorRef = true;
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const m = node.expression.name.text;
      if (m === "parseError") hasParseErrorCall = true;
      if (m === "subarray") hasSubarrayCall = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  const out: string[] = [];
  if (hasParseErrorCall && (isConsumer || hasRuntimeHopFailedRef)) {
    out.push(
      `[shared-capability-owner:runtime-hop-failed-decoder] ${relFromRepo}: hand-rolled RuntimeHopFailed/revert .parseError(...) decoding is forbidden; call decodeRuntimeHopFailedNative / revertedRuntimeHopNative from ${RUNTIME_HOP_FAILED_OWNER}`,
    );
  }
  if (hasFailureSelectorRef && hasSubarrayCall) {
    out.push(
      `[shared-capability-owner:runtime-hop-failed-decoder] ${relFromRepo}: hand-rolled 0x219f5d17/FAILURE_SELECTOR .subarray(...) decoding is forbidden; call decodeRuntimeHopFailedNative from ${RUNTIME_HOP_FAILED_OWNER}`,
    );
  }
  return out;
}

const R3A_SEAT_SELECTOR_OWNER = "listener/rust-enumerator/src/closure.rs";

function detectHandRolledR3aSeatSelectorViolations(relFromRepo: string, text: string): string[] {
  if (
    !text.includes("selectShortProtectedR3aCycles") &&
    !text.includes("protectedShort") &&
    !text.includes("protectedCycle") &&
    !text.includes("shortCycleSlots")
  ) {
    return [];
  }
  const ast = ts.createSourceFile(relFromRepo, text, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "selectShortProtectedR3aCycles" && node.body) {
      let hasLocalRankingLogic = false;
      const scanWrapper = (n: ts.Node): void => {
        if (
          ts.isForStatement(n) ||
          ts.isForOfStatement(n) ||
          ts.isForInStatement(n) ||
          ts.isWhileStatement(n) ||
          ts.isDoStatement(n)
        ) {
          hasLocalRankingLogic = true;
        }
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          /^(?:sort|reduce|forEach)$/.test(n.expression.name.text)
        ) {
          hasLocalRankingLogic = true;
        }
        ts.forEachChild(n, scanWrapper);
      };
      scanWrapper(node.body);
      if (hasLocalRankingLogic) {
        out.push(
          `[shared-capability-owner:r3a-seat-selector] ${relFromRepo}: selectShortProtectedR3aCycles must delegate to selectR3aSeatsNative from ${R3A_SEAT_SELECTOR_OWNER} without JS loops or ranking`,
        );
      }
    }
    if (ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isWhileStatement(node)) {
      const loopText = node.getText(ast);
      if (
        loopText.length < 7000 &&
        /\.push\s*\(/.test(loopText) &&
        /\b(?:protectedShort|protectedCycle|shortCycleSlots)\b/.test(loopText)
      ) {
        out.push(
          `[shared-capability-owner:r3a-seat-selector] ${relFromRepo}: hand-rolled JS short-protected seat ranking loop is forbidden; call selectR3aSeatsNative from ${R3A_SEAT_SELECTOR_OWNER}`,
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return out;
}

const STATE_STREAM_WS_HOT_ENGINE_OWNER =
  "listener/rust-enumerator/src/state_stream_codec.rs, listener/rust-enumerator/src/ws_stream.rs, listener/rust-enumerator/src/hot_pipeline.rs";
const FORBIDDEN_STATE_STREAM_CLASS_NAMES = new Set<string>([
  "LatestWinsStateStreamRunner",
  "BuilderStateStreamSource",
  "BuilderStateStreamCollector",
  "BuilderStateStreamAccumulator",
  "PropAmmBlockQuoteCache",
  "RuntimeSingleLegSelfHealController",
]);
const FORBIDDEN_STATE_STREAM_FN_NAMES = new Set<string>([
  "buildSlotReadWitness",
  "mockDrainLoop",
]);
const FORBIDDEN_STATE_STREAM_SWITCH_TOKENS = new Set<string>([
  "SEARCHER_STATE_STREAM_HOT_PIPELINE",
  "SEARCHER_STATE_STREAM_NATIVE_WS",
  "SEARCHER_STATE_STREAM_ENGINE",
]);
const STATE_STREAM_DUAL_ENGINE_SWITCH_CONTEXT_RE =
  /(?:stateStreamHot|state_stream_hot|stateStreamPipeline|hotPipelineMode|stateStreamEngine|state_stream_engine)/i;

function detectStateStreamWsAndHotEngineViolations(relFromRepo: string, text: string): string[] {
  if (
    !/(?:LatestWinsStateStreamRunner|BuilderStateStream(?:Source|Collector|Accumulator)|PropAmmBlockQuoteCache|RuntimeSingleLegSelfHealController|buildSlotReadWitness|mockDrainLoop|dynamic_rfq_executions|SEARCHER_STATE_STREAM_HOT_PIPELINE|SEARCHER_STATE_STREAM_NATIVE_WS|SEARCHER_STATE_STREAM_ENGINE|stateStreamHot|state_stream_hot|stateStreamPipeline|hotPipelineMode|stateStreamEngine|state_stream_engine)/i.test(
      text,
    )
  ) {
    return [];
  }
  const ast = ts.createSourceFile(relFromRepo, text, ts.ScriptTarget.Latest, true);
  const out = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && node.name && FORBIDDEN_STATE_STREAM_CLASS_NAMES.has(node.name.text)) {
      out.add(
        `[shared-capability-owner:state-stream-ws-and-hot-engine] ${relFromRepo}: class ${node.name.text} is forbidden in TS; use single-line Rust NativeStateStreamRuntime (${STATE_STREAM_WS_HOT_ENGINE_OWNER})`,
      );
    }
    if (ts.isFunctionDeclaration(node) && node.name && FORBIDDEN_STATE_STREAM_FN_NAMES.has(node.name.text)) {
      out.add(
        `[shared-capability-owner:state-stream-ws-and-hot-engine] ${relFromRepo}: function ${node.name.text} is forbidden in TS; owned by ${STATE_STREAM_WS_HOT_ENGINE_OWNER}`,
      );
    }
    if (ts.isMethodDeclaration(node) && node.body && ts.isIdentifier(node.name) && FORBIDDEN_STATE_STREAM_FN_NAMES.has(node.name.text)) {
      out.add(
        `[shared-capability-owner:state-stream-ws-and-hot-engine] ${relFromRepo}: method ${node.name.text} is forbidden in TS; owned by ${STATE_STREAM_WS_HOT_ENGINE_OWNER}`,
      );
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      (FORBIDDEN_STATE_STREAM_FN_NAMES.has(node.name.text) || FORBIDDEN_STATE_STREAM_CLASS_NAMES.has(node.name.text)) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer) || ts.isClassExpression(node.initializer))
    ) {
      out.add(
        `[shared-capability-owner:state-stream-ws-and-hot-engine] ${relFromRepo}: local ${node.name.text} implementation is forbidden in TS; use ${STATE_STREAM_WS_HOT_ENGINE_OWNER}`,
      );
    }
    if (ts.isIdentifier(node) && FORBIDDEN_STATE_STREAM_SWITCH_TOKENS.has(node.text)) {
      out.add(
        `[shared-capability-owner:state-stream-ws-and-hot-engine] ${relFromRepo}: dual-line switch ${node.text} is forbidden; Rust hot/WS engine is single-line (${STATE_STREAM_WS_HOT_ENGINE_OWNER})`,
      );
    }
    if (ts.isStringLiteralLike(node)) {
      for (const tok of FORBIDDEN_STATE_STREAM_SWITCH_TOKENS) {
        if (node.text.includes(tok)) {
          out.add(
            `[shared-capability-owner:state-stream-ws-and-hot-engine] ${relFromRepo}: dual-line switch literal "${tok}" is forbidden; Rust hot/WS engine is single-line (${STATE_STREAM_WS_HOT_ENGINE_OWNER})`,
          );
        }
      }
      if (node.text === "dynamic_rfq_executions") {
        out.add(
          `[shared-capability-owner:state-stream-ws-and-hot-engine] ${relFromRepo}: illegal record type "dynamic_rfq_executions" is forbidden; merge RFQ executions into frame_lifecycle.recordingFacts.cycleExecutions`,
        );
      }
      if (/^(?:shadow|off)$/i.test(node.text)) {
        let anchor: ts.Node | undefined = node;
        while (anchor && !ts.isStatement(anchor) && !ts.isTypeAliasDeclaration(anchor)) {
          anchor = anchor.parent;
        }
        if (anchor && STATE_STREAM_DUAL_ENGINE_SWITCH_CONTEXT_RE.test(anchor.getText(ast).slice(0, 800))) {
          out.add(
            `[shared-capability-owner:state-stream-ws-and-hot-engine] ${relFromRepo}: TS dual-engine "${node.text}" switch is forbidden; single-line Rust runtime is mandatory (${STATE_STREAM_WS_HOT_ENGINE_OWNER})`,
          );
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return [...out];
}

const STATE_STREAM_JOURNAL_OWNER = "listener/rust-enumerator/src/state_stream_journal.rs";
const STATE_STREAM_FRAMES_JSONL_RE = /state-stream-frames.*\.jsonl/i;
const FORBIDDEN_RECORDER_IO_CALLS = new Set<string>([
  "openSync",
  "writeFile",
  "writeFileSync",
  "writeSync",
  "createWriteStream",
  "appendFile",
  "appendFileSync",
]);

function detectHandRolledStateStreamJournalViolations(relFromRepo: string, text: string): string[] {
  if (!text.includes("state-stream-frames") && !text.includes("LiveStateStreamFrameRecorder")) {
    return [];
  }
  const ast = ts.createSourceFile(relFromRepo, text, ts.ScriptTarget.Latest, true);
  const out = new Set<string>();
  const framesPathVars = new Set<string>();
  const writeFdVars = new Set<string>();

  const exprTargetsFramesJsonl = (expr: ts.Expression): boolean => {
    const raw = expr.getText(ast);
    if (STATE_STREAM_FRAMES_JSONL_RE.test(raw)) return true;
    if (ts.isIdentifier(expr) && framesPathVars.has(expr.text)) return true;
    return false;
  };

  const isReadOnlyOpenMode = (arg: ts.Expression | undefined): boolean => {
    if (!arg) return true;
    if (ts.isStringLiteralLike(arg)) {
      return arg.text === "r" || arg.text === "rs";
    }
    return false;
  };

  const collectVars = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (STATE_STREAM_FRAMES_JSONL_RE.test(node.initializer.getText(ast))) {
        framesPathVars.add(node.name.text);
      }
      if (ts.isCallExpression(node.initializer)) {
        const callee = ts.isIdentifier(node.initializer.expression)
          ? node.initializer.expression.text
          : ts.isPropertyAccessExpression(node.initializer.expression)
            ? node.initializer.expression.name.text
            : "";
        if (
          callee === "openSync" &&
          node.initializer.arguments.length >= 1 &&
          exprTargetsFramesJsonl(node.initializer.arguments[0]!) &&
          !isReadOnlyOpenMode(node.initializer.arguments[1])
        ) {
          writeFdVars.add(node.name.text);
        }
      }
    }
    ts.forEachChild(node, collectVars);
  };
  collectVars(ast);

  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && node.name?.text === "LiveStateStreamFrameRecorder") {
      out.add(
        `[shared-capability-owner:state-stream-journal] ${relFromRepo}: class LiveStateStreamFrameRecorder is physically deleted in single-line Wave C; Rust ${STATE_STREAM_JOURNAL_OWNER} is sole journal writer`,
      );
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "LiveStateStreamFrameRecorder" &&
      node.initializer &&
      (ts.isClassExpression(node.initializer) || ts.isFunctionExpression(node.initializer) || ts.isArrowFunction(node.initializer))
    ) {
      out.add(
        `[shared-capability-owner:state-stream-journal] ${relFromRepo}: local LiveStateStreamFrameRecorder implementation is forbidden; Rust ${STATE_STREAM_JOURNAL_OWNER} is sole journal writer`,
      );
    }
    if (ts.isCallExpression(node)) {
      const leaf = ts.isIdentifier(node.expression)
        ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : "";
      const arg0 = node.arguments[0];
      if (arg0) {
        if (
          (leaf === "createWriteStream" ||
            leaf === "appendFileSync" ||
            leaf === "appendFile" ||
            leaf === "writeFileSync" ||
            leaf === "writeFile") &&
          exprTargetsFramesJsonl(arg0)
        ) {
          out.add(
            `[shared-capability-owner:state-stream-journal] ${relFromRepo}: direct ${leaf} to state-stream-frames*.jsonl is forbidden; use ${STATE_STREAM_JOURNAL_OWNER}`,
          );
        } else if (leaf === "openSync" && exprTargetsFramesJsonl(arg0) && !isReadOnlyOpenMode(node.arguments[1])) {
          out.add(
            `[shared-capability-owner:state-stream-journal] ${relFromRepo}: direct write-mode openSync to state-stream-frames*.jsonl is forbidden; use ${STATE_STREAM_JOURNAL_OWNER}`,
          );
        } else if (
          leaf === "writeSync" &&
          (exprTargetsFramesJsonl(arg0) || (ts.isIdentifier(arg0) && writeFdVars.has(arg0.text)))
        ) {
          out.add(
            `[shared-capability-owner:state-stream-journal] ${relFromRepo}: direct writeSync to state-stream-frames*.jsonl is forbidden; use ${STATE_STREAM_JOURNAL_OWNER}`,
          );
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return [...out];
}

const BACKRUN_ROUTE_TEMPLATE_COMPILER_OWNER = "listener/src/searcher/backrun/backrun-route-compiler.ts";

function detectHandRolledBackrunRouteTemplateCompilerViolations(relFromRepo: string, text: string): string[] {
  if (!text.includes("compileCycleTemplateOnly") && !(text.includes("amountOffsets16") && text.includes("minReturnOffsets"))) {
    return [];
  }
  const ast = ts.createSourceFile(relFromRepo, text, ts.ScriptTarget.Latest, true);
  const out = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.body && node.name?.text === "compileCycleTemplateOnly") {
      out.add(
        `[shared-capability-owner:backrun-route-template-compiler] ${relFromRepo}: local function compileCycleTemplateOnly is forbidden; ${BACKRUN_ROUTE_TEMPLATE_COMPILER_OWNER} is sole template compiler`,
      );
    }
    if (
      ts.isMethodDeclaration(node) &&
      node.body &&
      (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
      node.name.text === "compileCycleTemplateOnly"
    ) {
      out.add(
        `[shared-capability-owner:backrun-route-template-compiler] ${relFromRepo}: local method compileCycleTemplateOnly is forbidden; ${BACKRUN_ROUTE_TEMPLATE_COMPILER_OWNER} is sole template compiler`,
      );
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "compileCycleTemplateOnly" &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      out.add(
        `[shared-capability-owner:backrun-route-template-compiler] ${relFromRepo}: local compileCycleTemplateOnly implementation is forbidden; ${BACKRUN_ROUTE_TEMPLATE_COMPILER_OWNER} is sole template compiler`,
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return [...out];
}

export const PURE_RUST_ZERO_NAPI_MODULES = Object.freeze([
  "closure.rs",
  "flight_recorder.rs",
  "r2_receipt_decode.rs",
  "state_stream_codec.rs",
  "deadline_grid_abi.rs",
  "state_stream_journal.rs",
  "exec_facts.rs",
  "econ_rules.rs",
  "state_stream_contracts.rs",
  "hot_pipeline.rs",
  "ws_stream.rs",
] as const);

export const PURE_RUST_ZERO_JSON_VALUE_MODULES = Object.freeze([
  "state_stream_codec.rs",
  "deadline_grid_abi.rs",
  "state_stream_journal.rs",
  "exec_facts.rs",
  "econ_rules.rs",
  "state_stream_contracts.rs",
  "hot_pipeline.rs",
  "ws_stream.rs",
] as const);

export const RUST_MODULE_LINE_BUDGETS: Readonly<Record<string, number>> = Object.freeze({
  "hot_pipeline.rs": 4_000,
  "ws_stream.rs": 2_500,
});

const FORBIDDEN_RUST_NAPI_RE =
  /\b(?:napi(?:_derive|_sys)?|ThreadsafeFunction|ThreadSafeFunction|JsBuffer|JsObject|JsFunction|JsUnknown)\b|#\s*\[\s*napi\b/i;

export function stripRustLiteralsAndComments(raw: string): string {
  return raw.replace(/r(#+)"[\s\S]*?"\1|"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, " ");
}

export function stripRustCfgTestSection(stripped: string): string {
  const m = /#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/.exec(stripped);
  return m ? stripped.slice(0, m.index) : stripped;
}

export function checkPureRustSourceText(
  fileName: string,
  raw: string,
  opts: {
    readonly forbidNapi?: boolean;
    readonly forbidSerdeJsonValue?: boolean;
    readonly maxLines?: number;
  },
): string[] {
  const out: string[] = [];
  const stripped = stripRustLiteralsAndComments(raw);
  if (!stripped.trim()) {
    out.push(`[pure-rust-core] ${fileName}: module is empty`);
    return out;
  }
  if (opts.forbidNapi) {
    const m = FORBIDDEN_RUST_NAPI_RE.exec(stripped);
    if (m) {
      out.push(
        `[pure-rust-core:zero-napi] ${fileName}: forbidden Node/N-API binding token "${m[0]}" in pure-Rust core module`,
      );
    }
  }
  if (opts.forbidSerdeJsonValue) {
    const domainOnly = stripRustCfgTestSection(stripped);
    if (/\bserde_json\s*::\s*Value\b/.test(domainOnly)) {
      out.push(
        `[pure-rust-core:zero-json-value] ${fileName}: forbidden serde_json::Value in core domain structs/logic`,
      );
    }
  }
  if (opts.maxLines !== undefined) {
    const lineCount = raw.split(/\r?\n/).length;
    if (lineCount > opts.maxLines) {
      out.push(
        `[pure-rust-core:line-budget] ${fileName}: ${lineCount} lines exceeds Wave C clean budget (${opts.maxLines} lines)`,
      );
    }
  }
  return out;
}

export function pureRustCoreViolations(rustSrcDir: string): string[] {
  const out: string[] = [];
  const zeroJsonSet = new Set<string>(PURE_RUST_ZERO_JSON_VALUE_MODULES);
  const walkRust = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = join(dir, e.name);
      return e.isDirectory() ? walkRust(p) : e.isFile() && e.name.endsWith(".rs") ? [p] : [];
    });

  for (const fileName of PURE_RUST_ZERO_NAPI_MODULES) {
    const fullPath = join(rustSrcDir, fileName);
    if (!existsSync(fullPath)) {
      out.push(`[pure-rust-core] missing required pure-Rust core module ${fileName}`);
      continue;
    }
    const raw = readFileSync(fullPath, "utf8");
    out.push(
      ...checkPureRustSourceText(fileName, raw, {
        forbidNapi: true,
        forbidSerdeJsonValue: zeroJsonSet.has(fileName),
        maxLines: RUST_MODULE_LINE_BUDGETS[fileName],
      }),
    );
    const modDir = join(rustSrcDir, fileName.replace(/\.rs$/, ""));
    if (existsSync(modDir)) {
      for (const subFile of walkRust(modDir)) {
        const subRel = relative(rustSrcDir, subFile).replaceAll("\\", "/");
        out.push(
          ...checkPureRustSourceText(subRel, readFileSync(subFile, "utf8"), {
            forbidNapi: true,
            forbidSerdeJsonValue: zeroJsonSet.has(fileName),
          }),
        );
      }
    }
  }
  return out;
}

export function builderStateStreamSourceFacadeViolations(relFromRepo: string, raw: string): string[] {
  const ast = ts.createSourceFile(relFromRepo, raw, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const checkConstInit = (declText: string, node: ts.Node): boolean => {
    let ok = true;
    const walk = (n: ts.Node): void => {
      if (
        ts.isForStatement(n) ||
        ts.isForOfStatement(n) ||
        ts.isForInStatement(n) ||
        ts.isWhileStatement(n) ||
        ts.isDoStatement(n) ||
        ts.isArrowFunction(n) ||
        ts.isFunctionExpression(n) ||
        ts.isClassExpression(n)
      ) {
        ok = false;
      }
      if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
        const callee = n.expression.getText(ast);
        if (!/^(?:Object\.freeze|BigInt|RegExp)$/.test(callee)) {
          ok = false;
        }
      }
      ts.forEachChild(n, walk);
    };
    walk(node);
    return ok && !/=>|\bfunction\b|\bclass\b/.test(declText);
  };

  for (const stmt of ast.statements) {
    if (
      ts.isTypeAliasDeclaration(stmt) ||
      ts.isInterfaceDeclaration(stmt) ||
      ts.isEnumDeclaration(stmt) ||
      ts.isEmptyStatement(stmt)
    ) {
      continue;
    }
    if (ts.isImportDeclaration(stmt) && stmt.importClause?.isTypeOnly) {
      continue;
    }
    if (ts.isExportDeclaration(stmt)) {
      if (stmt.isTypeOnly) continue;
      if (
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause) &&
        stmt.exportClause.elements.every((e) => e.isTypeOnly || /^[A-Z][A-Z0-9_]+$/.test(e.name.text))
      ) {
        continue;
      }
    }
    if (ts.isVariableStatement(stmt) && (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0) {
      for (const d of stmt.declarationList.declarations) {
        const declText = d.getText(ast);
        if (!d.initializer || !checkConstInit(declText, d)) {
          out.push(
            `[single-line-teardown:facade] ${relFromRepo}: executable declaration forbidden in pure types/constants facade (${declText.slice(0, 70)})`,
          );
        }
      }
      continue;
    }
    out.push(
      `[single-line-teardown:facade] ${relFromRepo}: non-type/non-constant statement forbidden in pure facade (${stmt.getText(ast).slice(0, 70)})`,
    );
  }
  return out;
}

export function singleLineTeardownViolations(
  files: ReadonlyArray<{ readonly relFromRepo: string; readonly text: string }>,
): string[] {
  const out: string[] = [];
  for (const { relFromRepo, text } of files) {
    const norm = relFromRepo.replaceAll("\\", "/");
    if (!norm.startsWith("listener/src/searcher/")) continue;
    if (/(?:^|\/)(?:test|tests|fixtures)\//.test(norm) || /\.test\.(?:ts|mts|mjs|js)$/.test(norm)) continue;
    out.push(...detectStateStreamWsAndHotEngineViolations(norm, text));
    out.push(...detectHandRolledStateStreamJournalViolations(norm, text));
    if (norm === "listener/src/searcher/orderflow/builder-state-stream-source.ts") {
      out.push(...builderStateStreamSourceFacadeViolations(norm, text));
    }
  }
  return out;
}

/**
 * Minimal owner checks for shared capabilities consolidated in V3 & Wave A-C. Each capability may
 * only be hand-implemented inside its owner file; everyone else must call the owner's API.
 */
export const SHARED_CAPABILITY_OWNERS: ReadonlyArray<{
  readonly id: string;
  readonly owner: string;
  readonly api: string;
  /** Optional thin-bridge or contract files exempt from the non-owner pattern check. */
  readonly exemptFiles?: readonly string[];
  /** Hand-rolled implementations forbidden outside the owner. */
  readonly patterns: readonly RegExp[];
  /** If a file matches `when`, it must also reference `token` (i.e. go through the owner). */
  readonly requires?: { readonly when: RegExp; readonly token: string };
  /** Optional AST-based hand-rolled detector (immune to comments, strings, and renamed helpers). */
  readonly astCheck?: (relFromRepo: string, text: string) => readonly string[];
}> = Object.freeze([
  {
    id: "rpc-error-classifier",
    owner: "listener/src/shared/rpc/execution-error-classifier.ts",
    api: "isRethEvmHaltError / isRethExecutionFailure / classifyRpcError",
    patterns: [/EVM error:/i],
  },
  {
    id: "prefix-replay-block-overrides",
    owner: "listener/src/searcher/simulator/prefix-replay.ts",
    api: "buildPrefixReplayBlockOverrides",
    patterns: [/\bprefixGasSum\s*\+[^;\n]*20_000_000n/],
    // Any entry that replays historical block transactions as a prefix must build its
    // blockOverrides through the shared owner (gas budget covers declared prefix gas limits).
    requires: { when: /[Bb]lockTxTo(?:Sim|Prefix)Call\b/, token: "buildPrefixReplayBlockOverrides" },
  },
  {
    id: "call-tree-folding",
    owner: CALL_TREE_FOLDING_OWNER,
    api: "resolveTransactionCallTreeFolding / extractFoldedDirectionalSwapLegs / classifyWinnerPools / foldCallTreeWrappersAndSubcalls / filterSubsumedNestedConversionEdges",
    patterns: [/\bfunction\s+(?:collectSubtreeHelpers|findFirstDescendantKnownPool)\b/],
    astCheck: detectHandRolledCallTreeFoldingViolations,
  },
  {
    id: "runtime-hop-failed-decoder",
    owner: RUNTIME_HOP_FAILED_OWNER,
    api: "decodeRuntimeHopFailedNative / decodeSolidityRevertHex / revertedRuntimeHopNative",
    exemptFiles: ["listener/src/searcher/simulator/rust-revm-state-bridge.ts"],
    patterns: [
      /\bRuntimeHopFailed\b[\s\S]{0,400}\.parseError\s*\(/,
      /\b0x219f5d17\b[\s\S]{0,400}\.subarray\s*\(/,
      /\bFAILURE_SELECTOR\b[\s\S]{0,400}\.subarray\s*\(/,
    ],
    astCheck: detectHandRolledRuntimeHopFailedDecoderViolations,
  },
  {
    id: "r3a-seat-selector",
    owner: R3A_SEAT_SELECTOR_OWNER,
    api: "selectR3aSeatsNative / select_r3a_seats",
    exemptFiles: ["listener/src/searcher/simulator/rust-revm-state-bridge.ts"],
    patterns: [
      /\b(?:for|while)\s*\([\s\S]{0,600}(?:protectedShort|protectedCycle|shortCycleSlots)[\s\S]{0,400}\.push\s*\(/,
      /\bfunction\s+selectShortProtectedR3aCycles\b[\s\S]{0,600}\b(?:for|while)\s*\(/,
    ],
    astCheck: detectHandRolledR3aSeatSelectorViolations,
  },
  {
    id: "state-stream-ws-and-hot-engine",
    owner: STATE_STREAM_WS_HOT_ENGINE_OWNER,
    api: "NativeStateStreamRuntime / StateStreamRuntimeCore / HotPipelineEngine",
    patterns: [
      /\bclass\s+LatestWinsStateStreamRunner\b/,
      /\bclass\s+BuilderStateStreamSource\b/,
      /\bclass\s+BuilderStateStreamCollector\b/,
      /\bclass\s+BuilderStateStreamAccumulator\b/,
      /\bclass\s+PropAmmBlockQuoteCache\b/,
      /\bclass\s+RuntimeSingleLegSelfHealController\b/,
      /\bfunction\s+buildSlotReadWitness\b/,
      /\bfunction\s+mockDrainLoop\b/,
      /\bdynamic_rfq_executions\b/,
      /\bSEARCHER_STATE_STREAM_HOT_PIPELINE\b/,
      /\bSEARCHER_STATE_STREAM_NATIVE_WS\b/,
      /\bSEARCHER_STATE_STREAM_ENGINE\b/,
    ],
    astCheck: detectStateStreamWsAndHotEngineViolations,
  },
  {
    id: "state-stream-journal",
    owner: STATE_STREAM_JOURNAL_OWNER,
    api: "state_stream_journal::disk_writer / readStateStreamJournalSegments",
    patterns: [
      /\b(?:createWriteStream|writeSync|appendFileSync|openSync)\s*\([^)]*state-stream-frames[^)]*\.jsonl/,
      /\bclass\s+LiveStateStreamFrameRecorder\b/,
    ],
    astCheck: detectHandRolledStateStreamJournalViolations,
  },
  {
    id: "backrun-route-template-compiler",
    owner: BACKRUN_ROUTE_TEMPLATE_COMPILER_OWNER,
    api: "BackrunRouteCompilerImpl.{prewarmActiveLegs,getActiveLegVersions,resolveTokenToWethRatio,compileCycleTemplateOnly}",
    exemptFiles: [
      "listener/src/searcher/simulator/rust-revm-state-bridge.ts",
      "listener/src/searcher/simulator/state-stream-contracts.ts",
    ],
    patterns: [/\bfunction\s+compileCycleTemplateOnly\b/],
    astCheck: detectHandRolledBackrunRouteTemplateCompilerViolations,
  },
]);

export function sharedCapabilityOwnerViolations(files: ReadonlyArray<{ readonly relFromRepo: string; readonly text: string }>): string[] {
  const out: string[] = [];
  for (const { relFromRepo, text } of files) {
    if (/\.test\.(?:ts|mts|mjs|js)$/.test(relFromRepo) || /(?:^|\/)fixtures\//.test(relFromRepo)) continue;
    if (relFromRepo.endsWith("/test/execution-boundary.ts") || relFromRepo.endsWith("/test/boundary.ts")) continue;
    for (const cap of SHARED_CAPABILITY_OWNERS) {
      if (relFromRepo === cap.owner) continue;
      if (cap.exemptFiles?.includes(relFromRepo)) continue;
      if (cap.astCheck) {
        const astHits = cap.astCheck(relFromRepo, text);
        if (astHits.length > 0) {
          out.push(...astHits);
          continue;
        }
      } else {
        const hit = cap.patterns.find((re) => re.test(text));
        if (hit) out.push(`[shared-capability-owner:${cap.id}] ${relFromRepo}: hand-rolled ${cap.id} (${hit.source}); call ${cap.api} from ${cap.owner}`);
      }
      if (cap.requires && cap.requires.when.test(text) && !text.includes(cap.requires.token)) {
        out.push(`[shared-capability-owner:${cap.id}] ${relFromRepo}: replays historical prefixes (${cap.requires.when.source}) without ${cap.requires.token} from ${cap.owner}`);
      }
    }
  }
  return out;
}

