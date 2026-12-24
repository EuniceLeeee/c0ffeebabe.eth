// A read-only ESM load hook. Count calls on the actual one-transaction Gap path.
// No entry is replaced and no extra JS or TS source is written to the project.
import { registerHooks } from "node:module";
import ts from "typescript";
const targets = [
  ["/searcher/competitor-triage.ts", "scanBlockWindowTransactions", "ct.scan"],
  ["/searcher/venues/call-tree-pool-folding.ts", "resolveTransactionCallTreeFolding", "ct.resolve"],
];
registerHooks({
  load(url, context, nextLoad) {
    const value = nextLoad(url, context);
    if (!url.startsWith("file:")) return value;
    const target = targets.find(([suffix]) => new URL(url).pathname.endsWith(suffix));
    if (!target || value.source == null) return value;
    const [, name, tag] = target;
    const text = typeof value.source === "string" ? value.source : Buffer.from(value.source).toString("utf8");
    const ast = ts.createSourceFile("probe.ts", text, ts.ScriptTarget.Latest, true);
    const hits = [];
    function visit(n) {
      if (ts.isFunctionDeclaration(n) && n.name?.text === name && n.body) hits.push(n.body);
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name && n.initializer) {
        let value = n.initializer;
        // tsx/esbuild may wrap a named arrow in __name(fn, "localName").
        if (ts.isCallExpression(value) && ts.isIdentifier(value.expression) &&
            /^__name\d*$/.test(value.expression.text) && value.arguments[1]?.text === name) {
          value = value.arguments[0];
        }
        if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) hits.push(value.body);
      }
      ts.forEachChild(n, visit);
    }
    visit(ast);
    if (hits.length !== 1)
      throw Error(
        "Probe needs one named function or directly initialized arrow for " + name + "; got " + hits.length,
      );
    const body = hits[0],
      k = 'globalThis[Symbol.for("' + tag + '")]';
    const bump = k + "=(" + k + "??0)+1";
    const block = ts.isBlock(body);
    const start = body.getStart(ast) + (block ? 1 : 0),
      end = block ? start : body.end;
    const extra = block ? bump + ";" : "(" + bump + ",(" + text.slice(start, end) + "))";
    return { ...value, source: text.slice(0, start) + extra + text.slice(end) };
  },
});
