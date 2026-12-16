import ts from "typescript";

const OPTIMIZATION_POLICY_FLAG_PROPS = new Set([
  "streamlineExactClearApproval",
  "persistentEnsureAllowance",
  "elideEnclosingFlowBoundaryChecks",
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

// Inspect syntax so a renamed import or a comment cannot satisfy the check.
export function executionBoundaryViolations(file: string, text: string): string[] {
  const path = file.replaceAll("\\", "/").replace(/^src\/searcher\//, "");
  if (path.startsWith("test/")) return [];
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
      "LatestWinsStateStreamRunner",
      "BuilderBundleExecutor",
    ],
    "live-dryrun-replay-cli.ts": [
      "createProductionRuntime",
      "collectAndValidateReplayOverrides",
      "resolveRuntimeCodeRoot",
      "negotiateReleaseCliArgs",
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
    "runtime/public-mempool-backrun-trigger.ts": ["backrunSigningState", "recordHeadObserved", "recordTxEvent"],
    "runtime/mev-blocker-backrun-trigger.ts": ["backrunSigningState", "recordHeadObserved", "recordTxEvent"],
    "solver/solver.ts": ["multipleAmounts", "refineAmountBatches"],
    "execution/builder-bundle-channel.ts": ["signBackrunTarget", "backrunTargets"],
    "execution/mev-blocker-channel.ts": ["signBackrunTarget", "backrunTargets"],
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
  if (tradeCompilerOrTrigger) {
    forbidden.add("openStageBProbeSession");
    forbidden.add("startupPriceSessions");
    forbidden.add("compileSqlTrialLegs");
    forbidden.add("DIRECT_SOURCE_EXACT_CLEAR_OPTIMIZATION");
    forbidden.add("buildRuntimeAmountLeg");
  }
  if (path === "backrun/victim-evaluator.ts") {
    // Phase E: strategy evaluator must use shared `createSolverSearchSession`, never raw amount/batch primitives directly.
    forbidden.add("coarseAmounts");
    forbidden.add("selectRefinementBatch");
    forbidden.add("deduplicateSolverBatchItems");
  }
  if (protocolCandidateModule) {
    // Phase E2: protocol/family modules (`claim/*`, `venues/*`) may NEVER hold direct broadcast/submission authority.
    forbidden.add("BundleRouter");
    forbidden.add("DryRunBundleRouter");
    forbidden.add("createBundleRouter");
    forbidden.add("BuilderBundleExecutor");
    forbidden.add("MevBlockerChannel");
    forbidden.add("submit");
  }
  const checkOptFlagLiterals = !OPTIMIZATION_POLICY_ALLOWED_FILES.has(path);
  const mayHaveOptFlagLiteral = checkOptFlagLiterals && [...OPTIMIZATION_POLICY_FLAG_PROPS].some(p => text.includes(p));
  if (!required[path] && !runtime && !channel && !tradeCompilerOrTrigger && !protocolCandidateModule && !mayHaveOptFlagLiteral &&
      ![...forbidden].some(name => text.includes(name))) return [];
  const tree = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const requiredProps: Record<string, string[]> = {
    "main.ts": ["sharedOrderflowJournal"],
    "runtime/public-mempool-backrun-trigger.ts": ["sharedOrderflowJournal"],
  };
  const requiredCallProps: Record<string, Record<string, string[]>> = {
    "main.ts": {
      startPublicMempoolBackrunTrigger: ["sharedOrderflowJournal"],
    },
    "runtime/public-mempool-backrun-trigger.ts": {
      startBuilderStateStreamTrigger: ["sharedOrderflowJournal"],
      startMevBlockerBackrunTrigger: ["sharedOrderflowJournal"],
    },
  };
  const used = new Set<string>();
  const spreads = new Set<string>();
  const propNames = new Set<string>();
  const failures = new Set<string>();
  const reject = (name: string) => failures.add(`${path} bypasses shared execution via ${name}`);
  const objectHasProp = (arg: ts.Expression | undefined, prop: string): boolean => {
    if (!arg || !ts.isObjectLiteralExpression(arg)) return false;
    for (const p of arg.properties) {
      if (ts.isPropertyAssignment(p)) {
        const name = ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : "";
        if (name === prop) return true;
      } else if (ts.isShorthandPropertyAssignment(p) && p.name.text === prop) {
        return true;
      }
    }
    return false;
  };
  function visit(node: ts.Node) {
    if (ts.isSpreadAssignment(node) && ts.isPropertyAccessExpression(node.expression)) {
      spreads.add(node.expression.name.text);
    }
    if (ts.isPropertyAssignment(node)) {
      const propName = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : "";
      if (propName) propNames.add(propName);
      if (checkOptFlagLiterals && OPTIMIZATION_POLICY_FLAG_PROPS.has(propName)) {
        failures.add(`${path} hand-assembles execution optimization flag ${propName} outside execution-leg-policy.ts`);
      }
    }
    if (ts.isShorthandPropertyAssignment(node)) {
      propNames.add(node.name.text);
    }
    if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
      const name = (node.propertyName ?? node.name).text;
      const compatibilityExport = ts.isExportSpecifier(node) &&
        path === "runtime/live-blockscan-runtime.ts" && name === "createBlockScanLiveAmountSelectorFactory";
      if (forbidden.has(name) && !compatibilityExport) reject(name);
    }
    if (ts.isStringLiteral(node) && path === "execution/backrun-targets.ts" && node.text === "claim:") {
      failures.add(`${path} branches on protocol-specific literal "claim:" instead of opaque replacementGroupKey`);
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const expr = node.expression;
      const name = ts.isIdentifier(expr) ? expr.text : ts.isPropertyAccessExpression(expr) ? expr.name.text :
        ts.isElementAccessExpression(expr) && ts.isStringLiteral(expr.argumentExpression) ? expr.argumentExpression.text : "";
      used.add(name);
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
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  for (const name of required[path] ?? []) {
    if (!used.has(name)) failures.add(`${path} missing shared execution call ${name}`);
  }
  for (const name of requiredSpreads[path] ?? []) {
    if (!spreads.has(name)) failures.add(`${path} missing shared execution settings ${name}`);
  }
  for (const name of requiredProps[path] ?? []) {
    if (!propNames.has(name)) failures.add(`${path} missing required shared wiring property ${name}`);
  }
  return [...failures];
}
