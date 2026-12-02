import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  compareExamples,
  compareUpstreamEdgeKeys,
  inferHookDataState,
  mergeRawFundingRows,
  mergeUpstreamEdgeRows,
  upstreamEdgeSortKey,
  type UpstreamEdgeExample,
  type UpstreamEdgeRow,
} from "../sql-incremental-merge.js";
import {
  augmentSqlWithHookDataState,
  renderCombinedEdgesAndCensusSql,
  splitCombinedEdgesAndCensusRows,
  streamJsonArray,
  writePrettyJsonArray,
} from "../sql-incremental-window-cli.js";

const ADDR_A = "0x1111111111111111111111111111111111111111";
const ADDR_B = "0x2222222222222222222222222222222222222222";
const ADDR_C = "0x3333333333333333333333333333333333333333";
const V4_MGR = "0x000000000004444c5dc75cb358380d2e3de08a90";
const POOL_ID_1 = "0x" + "a1".repeat(32);

function makeExample(overrides: Partial<UpstreamEdgeExample> = {}): UpstreamEdgeExample {
  return {
    txHash: "0x" + "55".repeat(32),
    selectorTarget: ADDR_A,
    observedPoolAddress: ADDR_A,
    callPath: "0,1",
    innerSwapPath: null,
    hookData: null,
    receiptIndices: "1,2",
    evidence: "univ2-swap-event-transfer-pair",
    amountPoolOutRaw: "100",
    amountReceivedOutRaw: "100",
    amountVenueInRaw: "200",
    amountPayerInRaw: "200",
    conflictingFlow: null,
    ...overrides,
  };
}

function makeEdge(overrides: Partial<UpstreamEdgeRow> = {}): UpstreamEdgeRow {
  return {
    selector: "0x022c0d9f",
    poolAddress: ADDR_A,
    poolId: null,
    tokenIn: ADDR_B,
    tokenOut: ADDR_C,
    callTarget: ADDR_A,
    observedTargetSelector: true,
    verified: false,
    observations: "10",
    hookData: null,
    paramConsensus: "uniform",
    executionParams: JSON.stringify({ definitionSha256: "abc", recipes: [] }),
    evidenceTypes: ["univ2-swap-event-transfer-pair"],
    example: makeExample(),
    ...overrides,
  };
}

test("mergeUpstreamEdgeRows preserves associative monoid laws for observations, callTarget, paramConsensus, hookData, evidenceTypes, and example", () => {
  const sameParams = JSON.stringify({ definitionSha256: "v4sha", recipes: [{ index: 0, observed: [], missing: [] }] });
  const diffParams = JSON.stringify({ definitionSha256: "v4sha", recipes: [{ index: 0, observed: [{ key: "x", value: "1", kind: "argument" }], missing: [] }] });

  // Edge 1: V4 uniform hookData + uniform params across both windows -> stays uniform, sums observations, picks earlier txHash example
  const e1Prior = makeEdge({
    selector: "0x48c89491",
    poolAddress: V4_MGR,
    poolId: POOL_ID_1,
    callTarget: V4_MGR,
    observations: "12",
    hookData: "0x",
    paramConsensus: "uniform",
    executionParams: sameParams,
    evidenceTypes: ["univ4-swap-event-settlement"],
    example: makeExample({ txHash: "0x" + "88".repeat(32), selectorTarget: V4_MGR, observedPoolAddress: V4_MGR, hookData: "0x" }),
  });
  const e1Delta = makeEdge({
    selector: "0x48c89491",
    poolAddress: V4_MGR,
    poolId: POOL_ID_1,
    callTarget: V4_MGR,
    observations: "5",
    hookData: "0x",
    hookDataState: "uniform",
    paramConsensus: "uniform",
    executionParams: sameParams,
    evidenceTypes: ["univ4-swap-event-settlement", "trace-signed-swap-poolkey"],
    example: makeExample({ txHash: "0x" + "22".repeat(32), selectorTarget: V4_MGR, observedPoolAddress: V4_MGR, hookData: "0x" }),
  });

  // Edge 2: Conflicting hookData ("0x" vs "0x1234") and conflicting params -> degrades to hookData=null (nonuniform) & paramConsensus="nonuniform"
  const poolId2 = "0x" + "b2".repeat(32);
  const e2Prior = makeEdge({
    selector: "0x48c89491",
    poolAddress: V4_MGR,
    poolId: poolId2,
    callTarget: V4_MGR,
    observations: "3",
    hookData: "0x",
    paramConsensus: "uniform",
    executionParams: sameParams,
    example: makeExample({ txHash: "0x" + "33".repeat(32), selectorTarget: V4_MGR, hookData: "0x" }),
  });
  const e2Delta = makeEdge({
    selector: "0x48c89491",
    poolAddress: V4_MGR,
    poolId: poolId2,
    callTarget: ADDR_C, // divergent callTarget -> null
    observations: "7",
    hookData: "0x1234",
    hookDataState: "uniform",
    paramConsensus: "uniform",
    executionParams: diffParams,
    example: makeExample({
      txHash: "0x" + "99".repeat(32),
      selectorTarget: ADDR_C,
      hookData: "0x1234",
      conflictingFlow: { tokenIn: ADDR_B, tokenOut: ADDR_C, evidence: "x", receiptIndices: "1" },
    }),
  });

  // Edge 3: Brand-new pool discovered only in delta window
  const e3DeltaOnly = makeEdge({
    selector: "0x022c0d9f",
    poolAddress: ADDR_C,
    observations: "2",
  });

  const merged = mergeUpstreamEdgeRows({
    priorRows: [e1Prior, e2Prior],
    deltaRows: [e1Delta, e2Delta, e3DeltaOnly],
  });

  assert.equal(merged.stats.totalRows, 3);
  assert.equal(merged.stats.mergedExistingKeys, 2);
  assert.equal(merged.stats.newlyDiscoveredKeys, 1);
  assert.equal(merged.stats.totalObservations, 12 + 5 + 3 + 7 + 2);

  // Check strict TSV sort order (0x022c0d9f before 0x48c89491)
  assert.equal(merged.edges[0]!.selector, "0x022c0d9f");
  assert(compareUpstreamEdgeKeys(merged.edges[0]!, merged.edges[1]!) < 0);
  assert(compareUpstreamEdgeKeys(merged.edges[1]!, merged.edges[2]!) < 0);

  const m1 = merged.edges.find(e => e.poolId === POOL_ID_1)!;
  assert.equal(m1.observations, "17");
  assert.equal(m1.hookData, "0x");
  assert.equal(m1.callTarget, V4_MGR);
  assert.equal(m1.paramConsensus, "uniform");
  assert.equal(m1.executionParams, sameParams);
  assert.deepEqual(m1.evidenceTypes, ["trace-signed-swap-poolkey", "univ4-swap-event-settlement"]);
  assert.equal(m1.example.txHash, "0x" + "22".repeat(32), "smaller txHash wins when neither has conflictingFlow");
  assert.equal(merged.hookStates.get(upstreamEdgeSortKey(m1)), "uniform");
  assert(!Object.hasOwn(m1, "hookDataState"), "internal hookDataState must be stripped from edges.json rows");

  const m2 = merged.edges.find(e => e.poolId === poolId2)!;
  assert.equal(m2.observations, "10");
  assert.equal(m2.hookData, null);
  assert.equal(m2.callTarget, null);
  assert.equal(m2.paramConsensus, "nonuniform");
  assert.equal(m2.executionParams, null);
  assert.equal(m2.example.txHash, "0x" + "99".repeat(32), "non-null conflictingFlow sorts FALSE < TRUE first in BigQuery SQL");
  assert.equal(merged.hookStates.get(upstreamEdgeSortKey(m2)), "nonuniform");
});

test("mergeUpstreamEdgeRows distinguishes absent vs nonuniform hookData across 3 windows", () => {
  const pId = "0x" + "c3".repeat(32);
  // Window 1: Transfer-only V4 observation (hookData absent)
  const w1 = makeEdge({
    selector: "0x48c89491",
    poolAddress: V4_MGR,
    poolId: pId,
    hookData: null,
    example: makeExample({ hookData: null }),
  });
  assert.equal(inferHookDataState(w1), "absent");

  // Window 2: Inner swap observed with hookData = "0xabcd" -> absent + uniform("0xabcd") === uniform("0xabcd")!
  const w2 = makeEdge({
    selector: "0x48c89491",
    poolAddress: V4_MGR,
    poolId: pId,
    hookData: "0xabcd",
    hookDataState: "uniform",
    example: makeExample({ hookData: "0xabcd" }),
  });
  const m12 = mergeUpstreamEdgeRows({ priorRows: [w1], deltaRows: [w2] });
  assert.equal(m12.edges[0]!.hookData, "0xabcd");
  assert.equal(m12.hookStates.get(upstreamEdgeSortKey(w1)), "uniform");

  // Window 3: Conflicting inner swap -> degrades to nonuniform, and a 4th window cannot resurrect uniform!
  const w3 = makeEdge({
    selector: "0x48c89491",
    poolAddress: V4_MGR,
    poolId: pId,
    hookData: "0x",
    hookDataState: "uniform",
    example: makeExample({ hookData: "0x" }),
  });
  const m123 = mergeUpstreamEdgeRows({
    priorRows: m12.edges,
    deltaRows: [w3],
    priorHookStates: m12.hookStates,
  });
  assert.equal(m123.edges[0]!.hookData, null);
  assert.equal(m123.hookStates.get(upstreamEdgeSortKey(w1)), "nonuniform");

  const m1234 = mergeUpstreamEdgeRows({
    priorRows: m123.edges,
    deltaRows: [w2],
    priorHookStates: m123.hookStates,
  });
  assert.equal(m1234.edges[0]!.hookData, null, "nonuniform state is absorbing via priorHookStates");
});

test("mergeUpstreamEdgeRows replaces changed selectors while incrementally merging unchanged selectors", () => {
  const unchangedPrior = makeEdge({ selector: "0x022c0d9f", observations: "10" });
  const staleV4Prior = makeEdge({ selector: "0x48c89491", poolAddress: V4_MGR, poolId: POOL_ID_1, observations: "99" });
  const unchangedDelta = makeEdge({ selector: "0x022c0d9f", observations: "4" });
  const refreshedV4 = makeEdge({ selector: "0x48c89491", poolAddress: V4_MGR, poolId: POOL_ID_1, observations: "120" });

  const merged = mergeUpstreamEdgeRows({
    priorRows: [unchangedPrior, staleV4Prior],
    deltaRows: [unchangedDelta],
    replacedSelectors: new Set(["0x48c89491"]),
    replacementRows: [refreshedV4],
  });
  assert.equal(merged.edges.length, 2);
  assert.equal(merged.edges.find(e => e.selector === "0x022c0d9f")!.observations, "14");
  assert.equal(merged.edges.find(e => e.selector === "0x48c89491")!.observations, "120");
});

test("mergeRawFundingRows sums observations and selects latest (block_number DESC, transaction_index DESC, trace_address ASC)", () => {
  const prior = [
    {
      offerKey: "offer-weth",
      asset: ADDR_A,
      failure: null,
      provider: ADDR_B,
      selector: "0xe0232b42",
      callback: "0x31f57072",
      block_number: 26300000,
      block_hash: "0x" + "11".repeat(32),
      tx_hash: "0x" + "aa".repeat(32),
      transaction_index: 5,
      trace_address: "0,1",
      callback_path: "0,1,0",
      input: "0xe0232b4200",
      observations: 100,
    },
  ];
  const delta = [
    {
      offerKey: "offer-weth",
      asset: ADDR_A,
      failure: null,
      provider: ADDR_B,
      selector: "0xe0232b42",
      callback: "0x31f57072",
      block_number: 26500000,
      block_hash: "0x" + "22".repeat(32),
      tx_hash: "0x" + "bb".repeat(32),
      transaction_index: 2,
      trace_address: "0",
      callback_path: "0,0",
      input: "0xe0232b42ff",
      observations: 45,
    },
  ];
  const merged = mergeRawFundingRows(prior, delta);
  assert.equal(merged.length, 1);
  assert.equal(merged[0]!.observations, 145);
  assert.equal(merged[0]!.block_number, 26500000);
  assert.equal(merged[0]!.tx_hash, "0x" + "bb".repeat(32));
  assert(!Object.hasOwn(merged[0]!, "failure"), "offer rows must omit failure property");
  assert.equal(compareExamples(makeExample({ txHash: "0x01" }), makeExample({ txHash: "0x02" })), -1);
});

test("writePrettyJsonArray + streamJsonArray match JSON.stringify(items, null, 2) byte-for-byte and augmentSqlWithHookDataState transforms real SQL", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sql-inc-test-"));
  try {
    const rows = [makeEdge({ selector: "0x022c0d9f" }), makeEdge({ selector: "0x48c89491", poolId: POOL_ID_1, hookData: "0x" })];
    const filePath = path.join(tmpDir, "edges.json");
    const expectedText = JSON.stringify(rows, null, 2) + "\n";
    const expectedSha = createHash("sha256").update(expectedText).digest("hex");
    const actualSha = await writePrettyJsonArray(filePath, rows);
    assert.equal(actualSha, expectedSha);
    assert.equal(fs.readFileSync(filePath, "utf8"), expectedText);

    const parsed: UpstreamEdgeRow[] = [];
    for await (const r of streamJsonArray<UpstreamEdgeRow>(filePath)) {
      parsed.push(r);
    }
    assert.deepEqual(parsed, rows);

    const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../..");
    const { renderIndependentTraceEdges } = (await import(
      pathToFileURL(path.join(repoRoot, "scripts/independent-trace-edges.mjs")).href
    )) as Record<string, any>;
    const sampleSql: string = await renderIndependentTraceEdges(
      {
        chainId: 1,
        fromBlock: 26378390,
        toBlock: 26378400,
        firstTime: "2026-11-09T16:00:11.000000Z",
        lastTime: "2026-11-09T16:02:11.000000Z",
        headHash: "0x" + "ab".repeat(32),
        transactions: "1500",
      },
      {
        liveSelectorsOnly: true,
        fixedSource: { snapshotAt: "2026-11-29T07:00:00.000000Z" },
      },
    );
    const augmented = augmentSqlWithHookDataState(sampleSql, ["0x48c89491"]);
    assert(augmented.includes("END AS hookDataState,"));
    assert(augmented.includes("\nWHERE selector IN ('0x48c89491')\nGROUP BY "));
    assert(augmented.includes("globalThis.__mevTraceFlows"));
    assert(augmented.includes("EXISTS (SELECT 1 FROM UNNEST(t.traces) AS _sf"));

    const vm = await import("node:vm");
    const origBody = /LANGUAGE js AS r'''\n([\s\S]*?)\n''';/.exec(sampleSql)![1]!;
    const hoistBody = /LANGUAGE js AS r'''\n([\s\S]*?)\n''';/.exec(augmented)![1]!;
    const ctxOrig = vm.createContext({});
    const ctxHoist = vm.createContext({});
    const fnOrig = vm.runInContext(`(function(frames, logs) {\n${origBody}\n})`, ctxOrig);
    const fnHoist = vm.runInContext(`(function(frames, logs) {\n${hoistBody}\n})`, ctxHoist);
    const sampleFrames = [{ path: "", ok: true, kind: "call", sender: "0x" + "11".repeat(20), target: "0x" + "22".repeat(20), input: "0x022c0d9f", value: "0", output: null, paramInput: null, discoveryInput: null, discoveryOutput: null }];
    const sampleLogs = [{ idx: 0, emitter: "0x" + "33".repeat(20), topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"], data: "0x" + "00".repeat(31) + "01" }];
    assert.deepEqual(JSON.parse(JSON.stringify(fnHoist(sampleFrames, sampleLogs))), JSON.parse(JSON.stringify(fnOrig(sampleFrames, sampleLogs))));
    const cachedRunner = ctxHoist.__mevTraceFlows;
    assert.equal(typeof cachedRunner, "function");
    assert.deepEqual(JSON.parse(JSON.stringify(fnHoist([], []))), JSON.parse(JSON.stringify(fnOrig([], []))));
    assert.equal(ctxHoist.__mevTraceFlows, cachedRunner, "hoisted UDF must reuse singleton across invocations");

    const combinedSql = renderCombinedEdgesAndCensusSql(sampleSql, ["0x48c89491", "0x022c0d9f"]);
    assert.equal(
      (combinedSql.match(/CROSS JOIN UNNEST\(traceFlows\(/g) ?? []).length,
      1,
      "combined edges+census SQL must invoke traceFlows exactly once",
    );
    assert(combinedSql.includes("SELECT 'edge' AS rowKind, TO_JSON_STRING(e) AS payload FROM edgeRows AS e"));
    assert(combinedSql.includes("SELECT 'census' AS rowKind, TO_JSON_STRING(c) AS payload FROM censusRows AS c;"));

    const split = splitCombinedEdgesAndCensusRows([
      { rowKind: "edge", payload: JSON.stringify({ ...rows[0]!, observations: 12, hookDataState: "absent" }) },
      {
        rowKind: "census",
        payload: JSON.stringify({
          selector: "0x022c0d9f",
          selectorTxCount: 10,
          coveredTxCount: 10,
          fullyCoveredTxCount: 10,
          selectorCallCount: 12,
          preDedupDiscoveredCallCount: 12,
          uncoveredTargets: [],
        }),
      },
    ]);
    assert.equal(split.edges.length, 1);
    assert.equal(split.edges[0]!.observations, "12");
    assert.equal(split.edges[0]!.hookDataState, "absent");
    assert.equal(split.census["0x022c0d9f"]?.selectorCallCount, 12);

    const { compileEdgeDuckDbPlan } = await import("../parquet-trace-engine.js");
    const duckPlan = compileEdgeDuckDbPlan(augmented);
    assert.equal(duckPlan.hasExecutionParams, true);
    assert.equal(duckPlan.hasHookData, true);
    assert(duckPlan.frameStructDuckSql.includes("'path': _f.trace_address"));
    assert(duckPlan.frameStructDuckSql.includes("'paramInput':"));
    assert(duckPlan.frameStructDuckSql.includes("'discoveryOutput':"));
    assert(duckPlan.logStructDuckSql.includes("lower(_l.topics[1]) IN"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
