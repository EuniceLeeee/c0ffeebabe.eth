import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import { BLOCKSCAN_ENUMERATION_DEFAULTS } from "../blockscan-enumeration-config.js";
import {
  DirectedRateReferenceIndex,
  TokenToWethReferenceCache,
  tokenToWethReferencesFromRates,
  type RawTokenRate,
} from "../blockscan-amount-reference.js";
import { buildBlockScanEthView } from "../blockscan-eth-view.js";
import { enumeratePaired } from "../detector/blockscan-paired-enumerator.js";
import { blockScanEdgeKey } from "../venues/blockscan-state-capability.js";
import type { TokenEdge } from "../planner/token-graph.js";

const WETH = ADDR.WETH.toLowerCase();
const ETH = ethers.ZeroAddress;
const WBTC = ADDR.WBTC.toLowerCase();
const USDC = ADDR.USDC.toLowerCase();

function makeEdge(tokenIn: string, tokenOut: string, id: string): TokenEdge {
  return {
    tokenIn,
    tokenOut,
    adapterId: "test-swap",
    target: id,
    instanceKey: id,
    executionVariantKey: "swap",
    canonicalEdgeId: id as TokenEdge["canonicalEdgeId"],
    slotKind: "swap",
    edgeKind: "swap",
    leavesStandingPosition: false,
  };
}

test("canonical ETH == WETH 1:1 parity prevents fee-bearing ETH/WETH pools from discounting WETH.withdraw", () => {
  // Even with NO WETH.deposit edge and ONLY a 0.06%-fee UniV4 ETH->WETH pool (0.9994),
  // canonical Ethereum mainnet WETH/ETH parity anchors ETH at exact {1, 1}.
  const wethWithdraw = makeEdge(WETH, ETH, "weth-withdraw");
  const feeEthToWeth = makeEdge(ETH, WETH, "univ4-eth-weth-fee");
  const ethToWbtc = makeEdge(ETH, WBTC, "eth-wbtc");
  const wbtcToWeth = makeEdge(WBTC, WETH, "wbtc-weth");
  const edges = [wethWithdraw, feeEthToWeth, ethToWbtc, wbtcToWeth];

  const rates = new Map<string, RawTokenRate>([
    [blockScanEdgeKey(wethWithdraw), { num: 1n, den: 1n }],
    [blockScanEdgeKey(feeEthToWeth), { num: 9994n, den: 10000n }],
    [blockScanEdgeKey(ethToWbtc), { num: 1n, den: 30n }],
    [blockScanEdgeKey(wbtcToWeth), { num: 3003n, den: 100n }], // +10 bps arb
  ]);

  const staticMarks = tokenToWethReferencesFromRates(edges, (k) => rates.get(k), WETH);
  const index = new DirectedRateReferenceIndex(edges, (k) => rates.get(k), WETH);
  const cache = new TokenToWethReferenceCache(WETH);
  const cacheMarks = cache.get({
    sourceBlock: 1,
    sourceBlockHash: "0x" + "1".repeat(64),
    generation: 1,
    graph: { edges },
    coverage: { resolvedEdgeKeys: edges.map((e) => blockScanEdgeKey(e)) },
    mids: new Map([
      [blockScanEdgeKey(wethWithdraw), { edges: [wethWithdraw], kind: "external-swap", pool: "weth-withdraw", mid: 1, feeBps: 0, depthProxy: 1 }],
      [blockScanEdgeKey(feeEthToWeth), { edges: [feeEthToWeth], kind: "external-swap", pool: "univ4", mid: 1, feeBps: 6, depthProxy: 1 }],
      [blockScanEdgeKey(ethToWbtc), { edges: [ethToWbtc], kind: "external-swap", pool: "eth-wbtc", mid: 1 / 30, feeBps: 0, depthProxy: 1 }],
      [blockScanEdgeKey(wbtcToWeth), { edges: [wbtcToWeth], kind: "external-swap", pool: "wbtc-weth", mid: 30.03, feeBps: 0, depthProxy: 1 }],
    ]),
  } as Parameters<TokenToWethReferenceCache["get"]>[0]);

  for (const marks of [staticMarks, index.marks, cacheMarks]) {
    assert.deepEqual(marks.get(WETH), { num: 1n, den: 1n });
    assert.deepEqual(marks.get(ETH), { num: 1n, den: 1n }, "ETH must remain anchored 1:1 with canonical WETH");
  }

  // Incremental removal of feeEthToWeth must NOT drop ETH's 1:1 anchor
  index.update(new Map([[blockScanEdgeKey(feeEthToWeth), undefined]]), "dependencies");
  assert.deepEqual(index.marks.get(ETH), { num: 1n, den: 1n });

  // Non-ETH graphs must NOT invent a phantom 0x0 mark
  const noEthEdges = [makeEdge(USDC, WETH, "usdc-weth")];
  const noEthRates = new Map<string, RawTokenRate>([[blockScanEdgeKey(noEthEdges[0]!), { num: 1n, den: 3000n }]]);
  const noEthMarks = tokenToWethReferencesFromRates(noEthEdges, (k) => noEthRates.get(k), WETH);
  assert.equal(noEthMarks.has(ETH), false, "graphs without native ETH edges should not synthesize 0x0");

  // In BlockScanEthView, WETH->ETH value must be exact 1.000000 (not 0.9994)
  const mids = new Map([
    [blockScanEdgeKey(wethWithdraw), { kind: "external-swap" as const, pool: "weth-withdraw", edges: [wethWithdraw], mid: 1, feeBps: 0, depthProxy: 1, quoteAmountIn: 10n ** 18n, quoteAmountOut: 10n ** 18n }],
    [blockScanEdgeKey(feeEthToWeth), { kind: "external-swap" as const, pool: "univ4", edges: [feeEthToWeth], mid: 0.9994, feeBps: 0, depthProxy: 1, quoteAmountIn: 10n ** 18n, quoteAmountOut: 9994n * 10n ** 14n }],
    [blockScanEdgeKey(ethToWbtc), { kind: "external-swap" as const, pool: "eth-wbtc", edges: [ethToWbtc], mid: 1 / 30, feeBps: 0, depthProxy: 1, quoteAmountIn: 30n * 10n ** 18n, quoteAmountOut: 10n ** 18n }],
    [blockScanEdgeKey(wbtcToWeth), { kind: "external-swap" as const, pool: "wbtc-weth", edges: [wbtcToWeth], mid: 30.03, feeBps: 0, depthProxy: 1, quoteAmountIn: 10n ** 18n, quoteAmountOut: 3003n * 10n ** 16n }],
  ]);
  const view = buildBlockScanEthView(edges, mids, 50, true);
  const withdrawQuote = view.quotes.find((q) => q.tokenIn === WETH && q.tokenOut === ETH);
  assert.ok(withdrawQuote?.value);
  assert.equal(withdrawQuote.value.num, withdrawQuote.value.den, "WETH->ETH quote value must be exact 1:1");
});

test("enumeration defaults are maxHops=5 and hopTokensPerStep=12, capturing rank-#9 5-hop wrapper cycle", () => {
  assert.equal(BLOCKSCAN_ENUMERATION_DEFAULTS.maxHops, 5);
  assert.equal(BLOCKSCAN_ENUMERATION_DEFAULTS.hopTokensPerStep, 12);

  // Build 8 higher-ranked WETH outgoing decoys + 8 higher-ranked 0xwrap9 incoming decoys
  // + 1 rank-#9 1:1 wrapper starting a 5-hop profitable cycle:
  // WETH -> wrap9 (val=1.0, rank #9 in both directions) -> t2 -> t3 -> t4 -> WETH (+50 bps)
  const quotes = [
    ...Array.from({ length: 8 }, (_, i) => ({
      id: `decoy-out-${i}`,
      instance: `decoy-out-${i}`,
      tokenIn: WETH,
      tokenOut: `0x000000000000000000000000000000000000010${i}`,
      num: BigInt(1010 - i),
      den: 1000n,
      value: { num: BigInt(1010 - i), den: 1000n },
    })),
    ...Array.from({ length: 8 }, (_, i) => ({
      id: `decoy-in-${i}`,
      instance: `decoy-in-${i}`,
      tokenIn: `0x000000000000000000000000000000000000020${i}`,
      tokenOut: "0xwrap9",
      num: BigInt(1010 - i),
      den: 1000n,
      value: { num: BigInt(1010 - i), den: 1000n },
    })),
    { id: "h1", instance: "p1", tokenIn: WETH, tokenOut: "0xwrap9", num: 1000n, den: 1000n, value: { num: 1000n, den: 1000n } },
    { id: "h2", instance: "p2", tokenIn: "0xwrap9", tokenOut: "0xt2", num: 1000n, den: 1000n, value: { num: 1000n, den: 1000n } },
    { id: "h3", instance: "p3", tokenIn: "0xt2", tokenOut: "0xt3", num: 1000n, den: 1000n, value: { num: 1000n, den: 1000n } },
    { id: "h4", instance: "p4", tokenIn: "0xt3", tokenOut: "0xt4", num: 1005n, den: 1000n, value: { num: 1005n, den: 1000n } },
    { id: "h5", instance: "p5", tokenIn: "0xt4", tokenOut: WETH, num: 1000n, den: 1000n, value: { num: 1000n, den: 1000n } },
  ];
  const signals = [{ token: "0xt4", buy: "h4", sell: "h5", num: 1005n, den: 1000n }];

  const runWith = (hopTokensPerStep?: number) => {
    const found: string[] = [];
    enumeratePaired(
      {
        quotes,
        signals,
        funding: [WETH],
        maxHops: BLOCKSCAN_ENUMERATION_DEFAULTS.maxHops,
        minSpreadBps: 0,
        hopTokensPerStep,
        hopPoolsPerPair: 3,
        prefixPruningEnabled: true,
        maxPrefixDrawdownBps: 0,
        deadlineAtMs: Date.now() + 5_000,
        onCycle: (path) => { found.push(path.map((p) => p.id).join("/")); },
      },
      "joint-dfs",
      "typescript",
    );
    return found;
  };

  // Old Top=3 misses the rank-#9 wrapper cycle; new default Top=12 captures it cleanly
  assert.deepEqual(runWith(3), []);
  assert.deepEqual(runWith(undefined), ["h1/h2/h3/h4/h5"]);
});
