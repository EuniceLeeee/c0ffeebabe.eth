import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { compileSelectorExecutionSource, readSelectorProgramSourcesSync } from "../build-selector-execution-source.js";
import { selectExecutionPrograms } from "../venues/selector-program-role.js";
import { readSelectorDiscoveryRuleHash } from "../venues/selector-discovery-rule-hash.js";
import { normalizeSelectorNativeExecutionDefinition } from "../venues/selector-native-definition.js";
import { selectSingleExecution } from "../venues/selector-program-role.js";

test("every swap/protocol selector family with discover.mjs + edge-discovery.json owns canonical execution.source.json and identity.source.json", async () => {
  const nativeRoot = fileURLToPath(new URL("../venues/selector-native/", import.meta.url));
  const scriptsUrl = new URL("../../../../scripts/", import.meta.url);
  const dirs = readdirSync(nativeRoot, { withFileTypes: true })
    .filter(d => d.isDirectory() && /^selector-[0-9a-f]{8}-family$/.test(d.name))
    .map(d => d.name)
    .sort();

  const discoveredSwapProtocol: string[] = [];
  const discoveredClaim: string[] = [];
  const discoveredCredit: string[] = [];
  const expectedPrograms: Record<string, number> = {
    "selector-022c0d9f-family": 10,
    "selector-029b2f34-family": 2,
    "selector-07329bcd-family": 6,
    "selector-081579a5-family": 6,
    "selector-0b4c7e4d-family": 2,
    "selector-0c3e4b54-family": 2,
    "selector-0e08bda6-family": 6,
    "selector-0fbcee6e-family": 3,
    "selector-128acb08-family": 2,
    "selector-1a4d01d2-family": 7,
    "selector-24b31a0c-family": 2,
    "selector-3df02124-family": 10,
    "selector-3edd1128-family": 2,
    "selector-40c10f19-family": 2,
    "selector-44ee1986-family": 8,
    "selector-4515cef3-family": 2,
    "selector-65b2489b-family": 2,
    "selector-75b96abc-family": 2,
    "selector-7e3db030-family": 7,
    "selector-a6417ed6-family": 8,
    "selector-a7256d09-family": 9,
    "selector-afb43012-family": 7,
    "selector-b72df5de-family": 8,
    "selector-ce7d6503-family": 2,
    "selector-db006a75-family": 3,
    "selector-ddc1f59d-family": 7,
    "selector-de0e9a3e-family": 3,
    "selector-e2ad025a-family": 2,
    "selector-ea598cb0-family": 2,
    "selector-f1dc3cc9-family": 3,
  };
  let multiProgramCount = 0;

  for (const dirName of dirs) {
    const tag = dirName.slice("selector-".length, "selector-".length + 8);
    const fullDir = path.join(nativeRoot, dirName);
    const hasDiscover = existsSync(path.join(fullDir, "discover.mjs"));
    const hasEdgeJson = existsSync(path.join(fullDir, "edge-discovery.json"));
    if (!hasDiscover && !hasEdgeJson) continue;
    assert.equal(hasEdgeJson, true, `${dirName} must own edge-discovery.json`);
    const edgeRule = JSON.parse(readFileSync(path.join(fullDir, "edge-discovery.json"), "utf8"));
    assert.equal(
      hasDiscover,
      edgeRule.type === "familyModule",
      `${dirName} discover.mjs presence must match rule.type === "familyModule"`,
    );

    const selectorJsonPath = path.join(fullDir, `selector-${tag}.json`);
    assert.equal(existsSync(selectorJsonPath), true, `missing ${selectorJsonPath}`);
    const generated = JSON.parse(readFileSync(selectorJsonPath, "utf8"));

    if (generated.domain === "credit") {
      discoveredCredit.push(tag);
      continue;
    }

    assert(
      generated.domain === "swap" || generated.domain === "protocol" || generated.domain === "claim",
      `unexpected domain ${generated.domain} in ${dirName}`,
    );
    if (generated.domain === "claim") {
      discoveredClaim.push(tag);
    } else {
      discoveredSwapProtocol.push(tag);
    }

    const execSourcePath = path.join(fullDir, "execution.source.json");
    const idSourcePath = path.join(fullDir, "identity.source.json");
    assert.equal(existsSync(execSourcePath), true, `missing execution.source.json in ${dirName}`);
    assert.equal(existsSync(idSourcePath), true, `missing identity.source.json in ${dirName}`);

    const execSrc = JSON.parse(readFileSync(execSourcePath, "utf8"));
    const idSrc = JSON.parse(readFileSync(idSourcePath, "utf8"));
    assert.equal(execSrc.format, "selector-execution-template/v1", `${dirName} must use unified selector-execution-template/v1`);
    assert.equal(Object.hasOwn(execSrc, "template"), false, `${dirName} execution.source.json must be header-only without inline template`);
    assert.equal(Object.hasOwn(execSrc, "recipes"), false, `${dirName} execution.source.json must not embed inline recipes`);
    const dirUrl = new URL(`../venues/selector-native/${dirName}/`, import.meta.url);
    const programSources = readSelectorProgramSourcesSync(dirUrl);
    const ruleHash = await readSelectorDiscoveryRuleHash(dirUrl, scriptsUrl);
    const compiled = compileSelectorExecutionSource(execSrc, ruleHash, idSrc, programSources);
    assert.deepEqual(generated, compiled, `${dirName} generated IR differs from compiled source`);

    const def = normalizeSelectorNativeExecutionDefinition(compiled);
    assert(def.directState && def.directState.discoveryRuleHash === ruleHash, `${dirName} missing directState discoveryRuleHash`);
    const execPrograms = selectExecutionPrograms(def);
    assert.equal(
      execPrograms.length,
      expectedPrograms[dirName] ?? 1,
      `${dirName} unexpected execution program count`,
    );
    if (execPrograms.length > 1) multiProgramCount++;
    if (execPrograms.length === 1) {
      const single = selectSingleExecution(def);
      assert(single.programKey.length > 0);
    }
    const idPrograms = def.programs.filter(p => p.type === "independentIdentity");
    assert(idPrograms.length >= 1, `${dirName} must compile at least one independentIdentity program`);
  }

  assert.equal(
    multiProgramCount,
    Object.keys(expectedPrograms).length,
    `expected ${Object.keys(expectedPrograms).length} multi-program families, found ${multiProgramCount}`,
  );
  assert.deepEqual(discoveredCredit, ["032d2276", "10259f26", "4b3fd148", "4b8a3529", "50d8cd4b", "a415bcad", "f3fef3a3"]);
  assert.deepEqual(discoveredClaim, ["bc25cf77"]);
  assert.equal(discoveredSwapProtocol.length, 97);
});
