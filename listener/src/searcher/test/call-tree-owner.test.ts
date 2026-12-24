import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import {
  executionBoundaryViolations,
  SHARED_CAPABILITY_OWNERS,
  sharedCapabilityOwnerViolations,
} from "./execution-boundary.js";
import { EMPTY_FAMILY_CALL_FOLDING_POLICY } from "../venues/selector-family-call-folding.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const file = "venues/call-tree-pool-folding.ts",
  owner = "listener/src/searcher/" + file;
const absolute = join(root, file),
  identifier = "call-tree-folding",
  triage = "competitor-triage.ts";
const names = [
  "resolveTransactionCallTreeFolding",
  "foldCallTreeWrappersAndSubcalls",
  "classifyWinnerPools",
  "filterSubsumedNestedConversionEdges",
  "extractFoldedDirectionalSwapLegs",
];
const read = (p: string) => readFileSync(join(root, p), "utf8");
const shared = (path: string, text: string) =>
  sharedCapabilityOwnerViolations([{ relFromRepo: "listener/src/searcher/" + path, text }]);
const check = (path: string, text: string) => executionBoundaryViolations("src/searcher/" + path, text);
const literals = (path: string, text: string) =>
  check(path, text).filter((s) => s.includes("replay-no-hardcoded-protocol-wrappers"));
const violations = (path: string, text: string) =>
  [...shared(path, text), ...check(path, text)].filter((s) => s.includes(identifier));
const prefix = 'const invalid=(a:string)=>a.startsWith("0xabcde911")';
const selector = 'const KNOWN_SWAP_SELECTORS = new Set(["0x9908fc8b"]);';
const forward =
  'import { resolveTransactionCallTreeFolding as resolve } from "./venues/call-tree-pool-folding.js"; export const fold=(x)=>resolve(x);';
const walker =
  "function walk(n, parent, out) { const here = isKnownPool(n.to) ? n.to : parent; if (parent && !isKnownPool(n.to)) out.set(n.to,parent); for(const sub of n.calls??[]) walk(sub,here,out); }";
const count = "function count(n){ return 1+(n.calls??[]).reduce((a,c)=>a+count(c),0) }";

function parse(path: string) {
  return ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest, true);
}
function visit(n: ts.Node, fn: (x: ts.Node) => void) {
  fn(n);
  ts.forEachChild(n, (c) => visit(c, fn));
}
function runtimeImports(ast: ts.SourceFile) {
  const values: string[] = [];
  visit(ast, (n) => {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
      if (
        (ts.isImportDeclaration(n) && n.importClause?.isTypeOnly) ||
        (ts.isExportDeclaration(n) && n.isTypeOnly)
      )
        return;
      const bindings = ts.isImportDeclaration(n) ? n.importClause?.namedBindings : n.exportClause;
      if (
        bindings &&
        (ts.isNamedImports(bindings) || ts.isNamedExports(bindings)) &&
        bindings.elements.length > 0 &&
        bindings.elements.every((b) => b.isTypeOnly) &&
        !(ts.isImportDeclaration(n) && n.importClause?.name)
      )
        return;
      if (n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) values.push(n.moduleSpecifier.text);
    }
    if (
      ts.isCallExpression(n) &&
      (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(n.expression) && n.expression.text === "require")) &&
      n.arguments[0] &&
      ts.isStringLiteralLike(n.arguments[0])
    )
      values.push(n.arguments[0].text);
  });
  return values;
}
test("A08a | controls for the existing gate and legitimate unrelated trace traversal", () => {
  for (const sample of [prefix, selector]) assert.ok(literals(triage, sample).length, "invalid counterexample");
  for (const source of [count, forward, "// " + walker, "const note=" + JSON.stringify(walker)])
    assert.deepEqual(violations(triage, source), []);
});
test("A08b | exactly one registered call-tree-folding owner", () => {
  assert.deepEqual(
    SHARED_CAPABILITY_OWNERS.filter((x) => x.id === identifier).map((x) => x.owner),
    [owner],
  );
});
test("A08c | real A08 gate rejects address prefixes AND selector tables in the new owner", () => {
  for (const sample of [prefix, selector])
    assert.ok(literals(file, sample).length, "wrapper guard missing at " + file + " for " + sample);
  assert.deepEqual(literals(file, "const allowed=(addr, policy)=>policy.wrapperTargets.has(addr);"), []);
});
test("A08d | owner gate must reject a second walker after renaming, even beside a valid import", () => {
  for (const path of [triage, "live-run-gap-report.ts", "venues/another-replay-helper.ts"]) {
    for (const src of [walker, forward + "\n" + walker.replaceAll("walk", "aggregateVaults")]) {
      assert.ok(violations(path, src).length, "second folding decision accepted in " + path);
    }
  }
  assert.deepEqual(violations(file, walker), []);
});
test("A08e | real consumer modules contain no local folding implementations", () => {
  const bad: string[] = [];
  for (const path of [triage, "live-run-gap-report.ts"]) {
    const ast = parse(path);
    visit(ast, (n) => {
      if (
        ((ts.isFunctionDeclaration(n) && n.body) ||
          (ts.isVariableDeclaration(n) &&
            n.initializer &&
            (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer)))) &&
        n.name &&
        ts.isIdentifier(n.name) &&
        [...names, "collectSubtreeHelpers", "findFirstDescendantKnownPool"].includes(n.name.text)
      ) {
        bad.push(path + " " + n.name.text);
      }
    });
    bad.push(...violations(path, ast.text));
  }
  assert.deepEqual(bad, [], "move implementations to owner, retain compatibility via re-exports");
});
test("A08f | same owner for all APIs, original exports remain callable, no offline I/O or runtime dependency", async () => {
  assert.ok(existsSync(absolute), "missing " + owner);
  const source = parse(file);
  const disallowed = runtimeImports(source).filter((s) =>
    /^(?:node:)?(?:fs|net|tls|http|https|child_process|worker_threads|os)(?:\/|$)|(?:^|\/)(?:rpc|runtime|simulator|colab|production-families|competitor-triage|live-run-gap-report)(?:[.\/-]|$)/.test(
      s,
    ),
  );
  visit(source, (n) => {
    if (
      ts.isCallExpression(n) &&
      /^(?:(?:globalThis\.)?fetch|.*[Rr]pcCall|readFileSync|writeFileSync)$/.test(n.expression.getText(source))
    )
      disallowed.push(n.expression.getText(source));
  });
  assert.deepEqual(disallowed, []);
  assert.deepEqual([...literals(file, source.text), ...violations(file, source.text)], []);
  const m = await import(pathToFileURL(absolute).href);
  for (const k of names) assert.equal(typeof m[k], "function", k + " missing from owner");
  const old = await import("../competitor-triage.js");
  for (const k of names.slice(1, 4))
    assert.equal(typeof (old as any)[k], "function", k + " compatibility broken");
});
test("A08g | no runtime import path from Live, policy or Colab to the replay owner", () => {
  // Follow relative module imports, exports and literal dynamic imports. Ignore type-only edges.
  const visited = new Set<string>();
  const checkPath = (p: string, chain: string[]) => {
    if (p === absolute) assert.fail("offline owner reached via " + [...chain, file].join(" -> "));
    if (visited.has(p) || !existsSync(p)) return;
    visited.add(p);
    const rel = relative(root, p);
    for (const s of runtimeImports(parse(rel))) {
      if (!s.startsWith(".") || /\.(?:json|node)$/.test(s)) continue;
      const path = resolve(dirname(p), s.replace(/\.[cm]?[jt]s$/, "") + ".ts");
      checkPath(path, [...chain, rel]);
    }
  };
  function walk(dir: string) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (!["test", "fixtures", "__tests__"].includes(e.name)) walk(p);
        continue;
      }
      const rel = relative(root, p);
      if (!/\.ts$/.test(rel) || rel.endsWith(".d.ts")) continue;
      if (
        /^(?:runtime|backrun|simulator)\/|(?:^|\/)(?:colab-|production-runtime|main\.|blockscan-live-|selector-parity-physical-|selector-family-call-folding)/.test(
          rel,
        )
      )
        checkPath(p, []);
    }
  }
  walk(root);
  assert.ok(visited.size > 0);
});
const address = (n: number) => "0x" + (90000 + n).toString(16).padStart(40, "0");
const [sender, bot, router, other, helper, vault] = Array.from({ length: 6 }, (_, n) => address(n));
const known = new Set([router, other]);
const frame = (from: string, to: string, calls: any[] = []) => ({
  type: "CALL",
  from,
  to,
  input: "0x01020304",
  calls,
});
async function resolution(callTrace: any, entries: [string, string][] = []) {
  assert.ok(existsSync(absolute), "missing " + owner);
  const api = await import(pathToFileURL(absolute).href);
  const input = {
    callTrace,
    actors: new Set([sender, bot]),
    isKnownPool: (a: string) => known.has(a),
    knownCatalogAddresses: known,
    foldingPolicy: EMPTY_FAMILY_CALL_FOLDING_POLICY,
    fallbackPoolAddresses: [router, other, vault, helper],
    staticSubVaultToPool: new Map(entries),
  };
  return api.resolveTransactionCallTreeFolding(input);
}
test("A10 | transitive closure, consistent forward/reverse indexes and idempotent public API", async () => {
  const r = await resolution(
    frame(sender, bot, [frame(bot, router, [frame(router, helper, [frame(helper, vault)])])]),
    [[vault, other]],
  );
  assert.equal(r.foldedToCanonical.get(vault), router, "static fallback overrode transaction evidence");
  assert.equal(r.foldedToCanonical.get(helper), router);
  assert.deepEqual([...r.childrenByCanonical.get(router)].sort(), [vault, helper].sort());
  assert.equal(r.foldAddress(vault), router);
  assert.equal(r.foldAddress(other), other);
  const once = [...r.foldPoolAddresses([vault, helper, router, other])];
  assert.deepEqual([...once].sort(), [router, other].sort());
  assert.deepEqual([...r.foldPoolAddresses(once)], once);
});
test("A11 | trace absent, allow explicit static custody only, never fold actor or catalog pool", async () => {
  const bare = await resolution(null);
  assert.ok(!bare.foldedToCanonical.has(vault));
  const r = await resolution(null, [
    [vault, router],
    [bot, router],
    [sender, router],
    [other, router],
  ]);
  assert.equal(r.foldAddress(vault), router);
  for (const a of [sender, bot, other]) assert.ok(!r.foldedToCanonical.has(a));
  const loop = await resolution(null, [
    [vault, helper],
    [helper, vault],
  ]);
  for (const a of [vault, helper]) assert.ok(!loop.foldedToCanonical.has(a));
});
test("A12 | one helper reused under different pools cannot have a first/last-wins global owner", async () => {
  for (const order of [
    [router, other],
    [other, router],
  ]) {
    const r = await resolution(
      frame(
        sender,
        bot,
        order.map((p) => frame(bot, p, [frame(p, vault)])),
      ),
    );
    assert.ok(!r.foldedToCanonical.has(vault), "ambiguous owner was guessed from visit order");
    for (const p of order) assert.ok(![...(r.childrenByCanonical.get(p) ?? [])].includes(vault));
  }
});
