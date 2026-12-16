import ts from "typescript";

// Inspect syntax so a renamed import or a comment cannot satisfy the check.
export function executionBoundaryViolations(file: string, text: string): string[] {
  const path = file.replaceAll("\\", "/").replace(/^src\/searcher\//, "");
  if (path.startsWith("test/")) return [];
  const channel = /-channel\.ts$/.test(path);
  const runtime = path.startsWith("runtime/") || path.startsWith("backrun/") ||
    path === "blockscan-at-block-cli.ts" || path === "live-dryrun-replay-cli.ts";
  const required: Record<string, string[]> = {
    "runtime/live-blockscan-runtime.ts": ["createExecutionCore", "planExecutionPayment", "blockScan", "runFinalSimWithLowering"],
    "blockscan-at-block-cli.ts": ["createExecutionCore", "blockScan", "maybeSubmitBlockScanAtomic"],
    "runtime/backrun-victim-runtime.ts": ["createSimulator"],
    "backrun/victim-evaluator.ts": ["planExecutionPayment", "runFinalSimWithLowering", "coarseAmounts", "selectRefinementBatch"],
    "execution/execution-core.ts": ["createBlockScanLiveAmountSelectorFactory", "executionSimulationOptions"],
    "simulator/sim-amount-selector.ts": ["searchSimAmounts"],
    "execution/backrun-targets.ts": ["planExecutionPayment", "paymentSigningParams", "buildSignedBackrunTx"],
    "runtime/builder-state-stream-trigger.ts": ["backrunSigningState"],
    "runtime/public-mempool-backrun-trigger.ts": ["backrunSigningState"],
    "runtime/mev-blocker-backrun-trigger.ts": ["backrunSigningState"],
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
  if (path !== "execution/backrun-targets.ts") {
    forbidden.add("buildSignedBackrunTx");
  }
  if (channel || runtime) {
    forbidden.add("createBlockScanLiveAmountSelectorFactory");
    forbidden.add("paymentSigningParams");
    forbidden.add("cappedBribeWei");
  }
  if (!required[path] && !runtime && !channel && ![...forbidden].some(name => text.includes(name))) return [];
  const tree = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const used = new Set<string>();
  const spreads = new Set<string>();
  const failures = new Set<string>();
  const reject = (name: string) => failures.add(`${path} bypasses shared execution via ${name}`);
  function visit(node: ts.Node) {
    if (ts.isSpreadAssignment(node) && ts.isPropertyAccessExpression(node.expression)) {
      spreads.add(node.expression.name.text);
    }
    if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
      const name = (node.propertyName ?? node.name).text;
      const compatibilityExport = ts.isExportSpecifier(node) &&
        path === "runtime/live-blockscan-runtime.ts" && name === "createBlockScanLiveAmountSelectorFactory";
      if (forbidden.has(name) && !compatibilityExport) reject(name);
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const expr = node.expression;
      const name = ts.isIdentifier(expr) ? expr.text : ts.isPropertyAccessExpression(expr) ? expr.name.text :
        ts.isElementAccessExpression(expr) && ts.isStringLiteral(expr.argumentExpression) ? expr.argumentExpression.text : "";
      used.add(name);
      if (forbidden.has(name) || ((runtime || channel) && name === "EthSimulateV1Simulator")) reject(name);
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
  return [...failures];
}
