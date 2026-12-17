import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import ts from "typescript";

export const GUARDED_ACCEPTANCE_HOSTS = new Set([
  "test/protocol-acceptance-test.ts",
  "test/protocol-acceptance-cli.ts",
]);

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
      "resolveExecutionLegOptimization",
      "resolveHostSelectorScope",
      "resolveRequiredReadyTables",
      "materializeReadyCompanionTables",
      "validateReadyCompanionArtifactsContract",
    ],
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
    "runtime/public-mempool-backrun-trigger.ts": ["backrunSigningState", "recordHeadObserved", "recordTxEvent"],
    "runtime/mev-blocker-backrun-trigger.ts": ["backrunSigningState", "recordHeadObserved", "recordTxEvent"],
    "solver/solver.ts": ["multipleAmounts", "refineAmountBatches"],
    "execution/builder-bundle-channel.ts": ["signBackrunTarget", "backrunTargets"],
    "execution/mev-blocker-channel.ts": ["signBackrunTarget", "backrunTargets"],
    "execution/servo-channel.ts": ["signBackrunTarget", "backrunTargets"],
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
  }
  if (tradeCompilerOrTrigger) {
    forbidden.add("openStageBProbeSession");
    forbidden.add("startupPriceSessions");
    forbidden.add("compileSqlTrialLegs");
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
    forbidden.add("submit");
  }
  const checkOptFlagLiterals = !OPTIMIZATION_POLICY_ALLOWED_FILES.has(path);
  const mayHaveOptFlagLiteral = checkOptFlagLiterals && [...OPTIMIZATION_POLICY_FLAG_PROPS].some(p => text.includes(p));
  if (!required[path] && !runtime && !channel && !tradeCompilerOrTrigger && !protocolCandidateModule && !isGuardedAcceptanceHost && !mayHaveOptFlagLiteral &&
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
    "test/protocol-acceptance-test.ts": {
      compileSqlTrialLegs: ["liveOptimization"],
    },
  };
  const used = new Set<string>();
  const spreads = new Set<string>();
  const propNames = new Set<string>();
  const failures = new Set<string>();
  const reject = (name: string) => failures.add(`${path} bypasses shared execution via ${name}`);
  const checkGuardedAcceptanceImport = (specifier: string) => {
    if (!isGuardedAcceptanceHost) return;
    if (!specifier.startsWith(".")) return;
    const normalizedSpec = specifier.replaceAll("\\", "/");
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
    if (isGuardedAcceptanceHost) {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteralLike(node.moduleSpecifier)
      ) {
        checkGuardedAcceptanceImport(node.moduleSpecifier.text);
      }
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length > 0 &&
        ts.isStringLiteralLike(node.arguments[0]!)
      ) {
        checkGuardedAcceptanceImport(node.arguments[0]!.text);
      }
    }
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
