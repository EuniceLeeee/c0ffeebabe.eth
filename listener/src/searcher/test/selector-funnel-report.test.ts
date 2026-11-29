import assert from "node:assert/strict";
import test from "node:test";
import { buildSelectorFunnelReport, countValidSelectorCallFrames, formatSelectorFunnelReport } from "../analyze-selector-funnel.js";
import { sqlDirectionId, type SqlPriceEdge } from "../sql-edge-price-index.js";
import { GENERATED_PRODUCTION_FAMILY_ENTRIES } from "../generated/production-family-entries.generated.js";
import { sqlSourceTemplateVariantId } from "../sql-trial-variant.js";
import { selectExecutionPrograms } from "../venues/selector-program-role.js";

const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const pool = (n: string) => `0x${n.repeat(40)}`;

test("funnel report preserves 2-segment monotonicity and multi-program variant counts", () => {
  const def = GENERATED_PRODUCTION_FAMILY_ENTRIES
    .map(e => e.module.selectorFamilyModule.definition)
    .find(d => d.selector === "0x3df02124")!;
  const definitions = new Map([["0x3df02124", def]]);
  const makeEdge = (p: string): SqlPriceEdge => {
    const poolAddress = pool(p);
    return {
      candidateInstanceKey: sqlDirectionId({
        chainId: 1, selector: "0x3df02124", poolAddress, poolId: null, poolNamespace: null,
        tokenIn: WETH, tokenOut: USDC, tokenInId: null, tokenOutId: null,
      }),
      chainId: 1,
      selector: "0x3df02124",
      poolAddress,
      poolId: null,
      poolNamespace: null,
      tokenIn: WETH,
      tokenOut: USDC,
      tokenInId: null,
      tokenOutId: null,
    };
  };
  const eQuoted = makeEdge("1");
  const eReverted = makeEdge("2");
  const eUnfunded = makeEdge("3");
  const eSameToken = {
    ...makeEdge("4"),
    tokenOut: WETH,
    candidateInstanceKey: sqlDirectionId({
      chainId: 1, selector: "0x3df02124", poolAddress: pool("4"), poolId: null, poolNamespace: null,
      tokenIn: WETH, tokenOut: WETH, tokenInId: null, tokenOutId: null,
    }),
  };

  const exec0 = selectExecutionPrograms(def)[0]!;
  const variant0 = sqlSourceTemplateVariantId(exec0.programKey);

  const report = buildSelectorFunnelReport({
    exportDir: "/tmp/export",
    continuationDir: "/tmp/cont",
    definitions,
    candidateEdges: [eQuoted, eReverted, eUnfunded, eSameToken],
    upstreamCountsBySelector: new Map([["0x3df02124", 4]]),
    txCoverageBySelector: new Map([["0x3df02124", {
      selectorTxCount: 5,
      coveredTxCount: 4,
      uncoveredTargets: [{ target: pool("9"), count: 1 }],
    }]]),
    continuation: {
      source: { number: 26_500_000, hash: "0x" + "aa".repeat(32), generation: 26_500_000 },
      rows: new Map([
        [eQuoted.candidateInstanceKey, { status: "quoted", variantId: variant0 }],
        [eReverted.candidateInstanceKey, { status: "quote-failed" }],
        [eUnfunded.candidateInstanceKey, { status: "missing-valuation" }],
        [eSameToken.candidateInstanceKey, { status: "unsupported" }],
      ]),
      poolOriginVariants: new Map([[eQuoted.candidateInstanceKey, variant0]]),
      disabledEdgeIds: new Set(),
    },
  });

  assert.equal(report.rows.length, 1);
  const row = report.rows[0]!;
  assert.equal(row.selectorTxCount, 5);
  assert.equal(row.coveredTxCount, 4);
  assert.equal(row.discoveredEdges, 4);
  assert.equal(row.fundedEdges, 3); // eQuoted, eReverted, eSameToken
  assert.equal(row.boundEdges, 2);  // eSameToken fails tokenIn !== tokenOut bind
  assert.equal(row.quotedEdges, 1); // only eQuoted
  assert.equal(row.unfundedGap, 1);
  assert.equal(row.bindRejectGap, 1);
  assert.equal(row.revertOrDisabledGap, 1);
  assert.equal(row.variantBreakdown.length, 1);
  assert.equal(row.variantBreakdown[0]!.quotedCount, 1);

  const text = formatSelectorFunnelReport(report);
  assert.match(text, /0x3df02124/);
  assert.match(text, /4\/5 \(80%\)/);

  const valid = countValidSelectorCallFrames([
    { path: "", ok: true, kind: "call", sender: pool("a"), target: pool("b"), input: "0x3df0212400", value: "0", output: "0x" },
    { path: "0", ok: true, kind: "call", sender: pool("b"), target: pool("c"), input: "0x3df0212400", value: "0", output: "0x" },
    { path: "1", ok: false, kind: "call", sender: pool("b"), target: pool("d"), input: "0x3df0212400", value: "0", output: "0x" },
    { path: "1,0", ok: true, kind: "call", sender: pool("d"), target: pool("e"), input: "0x3df0212400", value: "0", output: "0x" },
  ], "0x3df02124");
  assert.equal(valid.length, 2);
});
