import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AbiCoder, ZeroAddress, keccak256 } from "ethers";
import {
  buildSelectorFunnelReport,
  countValidSelectorCallFrames,
  formatSelectorFunnelReport,
  parseLazyIdentityLiveLog,
  resolveLiveLogPath,
} from "../analyze-selector-funnel.js";
import { sqlDirectionId, type SqlPriceEdge } from "../sql-edge-price-index.js";
import { GENERATED_PRODUCTION_FAMILY_ENTRIES } from "../generated/production-family-entries.generated.js";
import { sqlSourceTemplateVariantId } from "../sql-trial-variant.js";
import type { SelectorNativeExecutionDefinition } from "../venues/selector-native-definition.js";
import { selectExecutionPrograms } from "../venues/selector-program-role.js";

const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const pool = (n: string) => `0x${n.repeat(40)}`;

test("funnel report preserves 2-segment monotonicity and multi-program variant counts", () => {
  const def = GENERATED_PRODUCTION_FAMILY_ENTRIES
    .map(e => e.module.selectorFamilyModule.definition)
    .find(d => d.selector === "0x3df02124")! as SelectorNativeExecutionDefinition;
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

test("funnel report shifts Curve staticFold rejections from revertOrDisabledGap to bindRejectGap and resets on restart markers", async t => {
  const def = GENERATED_PRODUCTION_FAMILY_ENTRIES
    .map(e => e.module.selectorFamilyModule.definition)
    .find(d => d.selector === "0x3df02124")! as SelectorNativeExecutionDefinition;
  const definitions = new Map([["0x3df02124", def]]);
  const makeEdge = (p: string, tokenOut = USDC): SqlPriceEdge => {
    const poolAddress = pool(p);
    return {
      candidateInstanceKey: sqlDirectionId({
        chainId: 1, selector: "0x3df02124", poolAddress, poolId: null, poolNamespace: null,
        tokenIn: WETH, tokenOut, tokenInId: null, tokenOutId: null,
      }),
      chainId: 1,
      selector: "0x3df02124",
      poolAddress,
      poolId: null,
      poolNamespace: null,
      tokenIn: WETH,
      tokenOut,
      tokenInId: null,
      tokenOutId: null,
    };
  };
  const eQuoted = makeEdge("1");
  const eStaticFold = makeEdge("2");
  const eReverted = makeEdge("3");
  const eUnfunded = makeEdge("4");
  const eSameToken = makeEdge("5", WETH);
  const variant0 = sqlSourceTemplateVariantId(selectExecutionPrograms(def)[0]!.programKey);

  const runDir = await mkdtemp(join(tmpdir(), "funnel-livelog-"));
  t.after(() => rm(runDir, { recursive: true, force: true }));
  const contDir = join(runDir, "output", "continuation");
  await mkdir(contDir, { recursive: true });
  const liveLog = join(runDir, "live.log");
  await writeFile(liveLog, [
    // Prior process run (must be discarded after restart marker)
    `[searcher/sql-source-lazy-identity] ${JSON.stringify({
      sourceBlock: 26499999,
      v4PoolKeysResolved: 99,
      unavailableBySelector: { "0x3df02124": { total: 9, staticFold: 9, missingBinding: 0 } },
    })}`,
    `[searcher/live-continuation] ${JSON.stringify({ phase: "restored", sourceBlock: 26500000 })}`,
    `[searcher/sql-source-lazy-identity] ${JSON.stringify({
      sourceBlock: 26500000,
      v4PoolKeysResolved: 0,
      unavailableBySelector: { "0x3df02124": { total: 1, staticFold: 1, missingBinding: 0 } },
    })}`,
  ].join("\n") + "\n");

  assert.equal(resolveLiveLogPath(contDir), liveLog);
  const parsed = parseLazyIdentityLiveLog(liveLog);
  assert.equal(parsed.v4PoolKeysResolved, 0);
  assert.deepEqual(parsed.unavailableBySelector.get("0x3df02124"), { total: 1, staticFold: 1, missingBinding: 0 });

  const report = buildSelectorFunnelReport({
    exportDir: "/tmp/export",
    continuationDir: contDir,
    definitions,
    candidateEdges: [eQuoted, eStaticFold, eReverted, eUnfunded, eSameToken],
    continuation: {
      source: { number: 26_500_000, hash: "0x" + "aa".repeat(32), generation: 26_500_000 },
      rows: new Map([
        [eQuoted.candidateInstanceKey, { status: "quoted", variantId: variant0 }],
        [eStaticFold.candidateInstanceKey, { status: "disabled-for-run" }],
        [eReverted.candidateInstanceKey, { status: "quote-failed" }],
        [eUnfunded.candidateInstanceKey, { status: "missing-valuation" }],
        [eSameToken.candidateInstanceKey, { status: "unsupported" }],
      ]),
      poolOriginVariants: new Map([[eQuoted.candidateInstanceKey, variant0]]),
      disabledEdgeIds: new Set([eStaticFold.candidateInstanceKey]),
    },
  });

  const row = report.rows[0]!;
  assert.equal(row.discoveredEdges, 5);
  assert.equal(row.fundedEdges, 4);
  assert.equal(row.boundEdges, 2); // eQuoted + eReverted; eSameToken (offline) + eStaticFold (live.log) rejected
  assert.equal(row.quotedEdges, 1);
  assert.equal(row.unfundedGap, 1);
  assert.equal(row.bindRejectGap, 2);
  assert.equal(row.revertOrDisabledGap, 1);
});

test("funnel report attributes V4 poolKeys(bytes25) fallback resolved edges without double-counting quoted edges", () => {
  const v4Def = GENERATED_PRODUCTION_FAMILY_ENTRIES
    .map(e => e.module.selectorFamilyModule.definition)
    .find(d => d.selector === "0x48c89491")! as SelectorNativeExecutionDefinition;
  const definitions = new Map([["0x48c89491", v4Def]]);
  const manager = "0x000000000004444c5dc75cb358380d2e3de08a90";
  const coder = AbiCoder.defaultAbiCoder();
  const makeTupleAndPoolId = (fee: number) => {
    const tuple = [USDC, WETH, fee, 60, ZeroAddress] as const;
    return {
      tuple,
      poolId: keccak256(coder.encode(["address", "address", "uint24", "int24", "address"], tuple)).toLowerCase(),
    };
  };
  const { poolId: pidFallbackQuoted } = makeTupleAndPoolId(500);
  const { poolId: pidFallbackReverted } = makeTupleAndPoolId(3000);
  const { poolId: pidFallbackUnavail } = makeTupleAndPoolId(10000);

  const makeV4Edge = (poolId: string): SqlPriceEdge => ({
    candidateInstanceKey: sqlDirectionId({
      chainId: 1, selector: "0x48c89491", poolAddress: manager, poolId, poolNamespace: "contract-pool-id",
      tokenIn: USDC, tokenOut: WETH, tokenInId: null, tokenOutId: null,
    }),
    chainId: 1,
    selector: "0x48c89491",
    poolAddress: manager,
    poolId,
    poolNamespace: "contract-pool-id",
    tokenIn: USDC,
    tokenOut: WETH,
    tokenInId: null,
    tokenOutId: null,
  });

  const eQuoted = makeV4Edge(pidFallbackQuoted);
  const eReverted = makeV4Edge(pidFallbackReverted);
  const eUnavail = makeV4Edge(pidFallbackUnavail);
  const variant0 = sqlSourceTemplateVariantId(selectExecutionPrograms(v4Def)[0]!.programKey);

  const report = buildSelectorFunnelReport({
    exportDir: "/tmp/export",
    continuationDir: null,
    definitions,
    candidateEdges: [eQuoted, eReverted, eUnavail],
    v4PoolKeysResolved: 2,
    lazyIdentityUnavailableBySelector: {
      "0x48c89491": { total: 1, staticFold: 0, missingBinding: 1 },
    },
    continuation: {
      source: { number: 26_500_000, hash: "0x" + "aa".repeat(32), generation: 26_500_000 },
      rows: new Map([
        [eQuoted.candidateInstanceKey, { status: "quoted", variantId: variant0 }],
        [eReverted.candidateInstanceKey, { status: "quote-failed" }],
        [eUnavail.candidateInstanceKey, { status: "disabled-for-run" }],
      ]),
      poolOriginVariants: new Map([[eQuoted.candidateInstanceKey, variant0]]),
      disabledEdgeIds: new Set([eUnavail.candidateInstanceKey]),
    },
  });

  const row = report.rows[0]!;
  assert.equal(row.discoveredEdges, 3);
  assert.equal(row.fundedEdges, 3);
  assert.equal(row.boundEdges, 2); // 0 rawDirect + 2 v4PoolKeysResolved (eQuoted + eReverted)
  assert.equal(row.quotedEdges, 1);
  assert.equal(row.bindRejectGap, 1); // eUnavail
  assert.equal(row.revertOrDisabledGap, 1); // eReverted
});
