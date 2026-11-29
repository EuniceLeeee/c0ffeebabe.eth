import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  replayRealTxDiscovery,
  replayRealTxExecution,
  loadCompiledSelectorFamily,
  verifySelectorRealTxFixture,
  type RealTxSelectorFixture,
} from "./selector-real-tx-replay-testkit.js";

const FIXTURE_TAGS = ["5b41b908", "65b2489b", "767691e7", "e2ad025a"] as const;

function loadFixture(tag: string): RealTxSelectorFixture {
  return JSON.parse(
    readFileSync(new URL(`./fixtures/real-tx/selector-${tag}.real-tx.json`, import.meta.url), "utf8"),
  ) as RealTxSelectorFixture;
}

for (const tag of FIXTURE_TAGS) {
  test(`real-tx replay 0x${tag}: enforces strict pre-dedup discovery parity by default and executes Zero-Mock BotVM`, async () => {
    const fixture = loadFixture(tag);
    const analysis = await verifySelectorRealTxFixture(fixture);
    assert(analysis.selectorTxCount >= 1);
    assert.equal(analysis.callParityOk, true);
    assert.equal(analysis.txParityOk, true);
    assert.equal(analysis.preDedupDiscoveredCallCount, analysis.selectorCallCount);
    assert.equal(analysis.edgesDiscovered, analysis.selectorCallCount);
    assert.equal(analysis.coveredTxCount, analysis.selectorTxCount);
    assert.equal(analysis.edgesVerified, analysis.edgesDiscovered);
    assert(analysis.reportLine.includes(`selector=0x${tag}`));
  });
}

test("real-tx replay rejects uncovered call frames by default and supports diagnostic or classifiedNonSwapExclude modes", async () => {
  const fixture = loadFixture("5b41b908");
  const coveredTx = fixture.transactions[0]!;
  // Simulate an unrelated contract sharing the same 4-byte selector (valid CALL frame, 0 Curve Swap logs)
  const unrelatedTarget = "0x0000000000000000000000000000000000cafeb0";
  const uncoveredTx = {
    ...coveredTx,
    txHash: "0x" + "ab".repeat(32),
    frames: coveredTx.frames.map(f =>
      f.input.slice(0, 10).toLowerCase() === "0x5b41b908" ? { ...f, target: unrelatedTarget } : f,
    ),
    logs: [],
  };
  const mixedFixture: RealTxSelectorFixture = {
    ...fixture,
    transactions: [coveredTx, uncoveredTx],
  };

  // (a) Default policy (enforceDiscoveryParity: true) fails hard with clear uncoveredTargets diagnostics
  await assert.rejects(
    () => verifySelectorRealTxFixture(mixedFixture, { log: () => {} }),
    err => {
      assert(err instanceof Error);
      assert.match(err.message, /selectorCallCount=2 preDedupDiscoveredCallCount=1/);
      assert.match(err.message, /selectorTxCount=2 coveredTxCount=1/);
      assert.match(err.message, new RegExp(`uncoveredTargets=${unrelatedTarget}\\(1\\)`));
      return true;
    },
  );

  // (b1) Diagnostic report mode (enforceDiscoveryParity: false) reports coverage without throwing
  const printed: string[] = [];
  const analysis = await verifySelectorRealTxFixture(mixedFixture, {
    enforceDiscoveryParity: false,
    log: line => {
      printed.push(line);
      process.stdout.write(`${line}\n`);
    },
  });

  assert.equal(analysis.selectorTxCount, 2);
  assert.equal(analysis.coveredTxCount, 1);
  assert.equal(analysis.selectorCallCount, 2);
  assert.equal(analysis.preDedupDiscoveredCallCount, 1);
  assert.equal(analysis.edgesDiscovered, 1);
  assert.equal(analysis.edgesVerified, 1);
  assert.equal(analysis.callParityOk, false);
  assert.equal(analysis.txParityOk, false);
  assert.equal(analysis.edgeGteSelectorTx, false);
  assert.equal(analysis.uncoveredTxs.length, 1);
  assert.deepEqual(analysis.uncoveredTxs[0]!.targets, [unrelatedTarget]);
  assert.equal(printed.length, 1);
  assert.match(printed[0]!, /callParity=NO \(1\/2\)/);
  assert.match(printed[0]!, /edge>=selectorTx=NO \(1\/2, 0\.50x\)/);
  assert.match(printed[0]!, new RegExp(`uncoveredTargets=${unrelatedTarget}\\(1\\)`));

  // (b2) Explicit classifiedNonSwapExclude satisfies strict parity (preDedupDiscoveredCallCount + classifiedExcludedCallCount === selectorCallCount)
  const classifiedLines: string[] = [];
  const classifiedAnalysis = await verifySelectorRealTxFixture(mixedFixture, {
    classifiedNonSwapExclude: frame =>
      frame.target?.toLowerCase() === unrelatedTarget ? "unrelated-4byte-collision" : null,
    log: line => {
      classifiedLines.push(line);
      process.stdout.write(`${line}\n`);
    },
  });
  assert.equal(classifiedAnalysis.selectorCallCount, 2);
  assert.equal(classifiedAnalysis.preDedupDiscoveredCallCount, 1);
  assert.equal(classifiedAnalysis.classifiedExcludedCallCount, 1);
  assert.deepEqual(classifiedAnalysis.classifiedExcludedByReason, { "unrelated-4byte-collision": 1 });
  assert.equal(classifiedAnalysis.selectorTxCount, 2);
  assert.equal(classifiedAnalysis.coveredTxCount, 1);
  assert.equal(classifiedAnalysis.classifiedExcludedTxCount, 1);
  assert.equal(classifiedAnalysis.callParityOk, true);
  assert.equal(classifiedAnalysis.txParityOk, true);
  assert.equal(classifiedAnalysis.uncoveredCalls.length, 0);
  assert.match(classifiedLines[0]!, /callParity=YES \(1\+1excl\/2\)/);
});

test("real-tx replay gate rejects immediately on unrecorded or reverting on-chain getters (no fake ABI callbacks)", async () => {
  const fixture = loadFixture("65b2489b");
  const sample = fixture.transactions[0]!;
  const { definition, rule, discoverFn } = await loadCompiledSelectorFamily("0x65b2489b");
  const { callFrames, edges } = await replayRealTxDiscovery({ selector: "0x65b2489b", rule, discoverFn, sample });

  // Drop recorded static calls to prove no fallback/handwritten mock can rescue missing on-chain getters.
  await assert.rejects(
    () =>
      replayRealTxExecution({
        definition,
        recordedStaticCalls: {},
        sample,
        edge: edges[0]!,
        callFrame: callFrames[0]!,
      }),
    /Unrecorded on-chain static call/,
  );
});

test("real-tx replay gate rejects immediately when BotVM swap routing arguments diverge from real mainnet calldata", async () => {
  const fixture = loadFixture("65b2489b");
  const sample = fixture.transactions[0]!;
  const { definition, rule, discoverFn } = await loadCompiledSelectorFamily("0x65b2489b");
  const { callFrames, edges } = await replayRealTxDiscovery({ selector: "0x65b2489b", rule, discoverFn, sample });

  // Corrupt the historical callFrame bought_id word (arg[1]) from 2 -> 1 to simulate a 2-coin-only index bug.
  const origInput = callFrames[0]!.input;
  const corruptedInput =
    origInput.slice(0, 10 + 64) +
    "0000000000000000000000000000000000000000000000000000000000000001" +
    origInput.slice(10 + 128);

  await assert.rejects(
    () =>
      replayRealTxExecution({
        definition,
        recordedStaticCalls: fixture.recordedStaticCalls,
        sample,
        edge: edges[0]!,
        callFrame: { ...callFrames[0]!, input: corruptedInput },
      }),
    /arg\[1\] \(uint256\): BotVM encoded 2 != real mainnet 1/,
  );
});
