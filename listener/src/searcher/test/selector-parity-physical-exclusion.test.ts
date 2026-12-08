import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { Interface, ZeroAddress, toBeHex, zeroPadValue } from "ethers";
import {
  classifyPhysicalNonConversion,
} from "../selector-parity-physical-exclusion.js";
import {
  classifyPhysicalNonConversionFrameWithFlow,
  createPhysicalTxContext,
  filterPhysicallyValidDiscoveredEdges,
  verifyDiscoveredEdgePhysical1In1Out,
} from "../live-conversion-physics.mjs";
import { discoverFamilyEventEdges } from "../../../../scripts/selector-family-event-discovery.mjs";
import {
  assertPreDedupParityResult,
  evaluatePreAggregatedSelectorParity,
  type ParityReceiptLog,
  type ParityTraceFrame,
  type ParityTxSample,
} from "../selector-discovery-parity-gate.js";
import {
  buildSelectorFunnelReport,
  formatSelectorFunnelReport,
} from "../analyze-selector-funnel.js";
import { GENERATED_PRODUCTION_FAMILY_ENTRIES } from "../generated/production-family-entries.generated.js";
import type { SelectorNativeExecutionDefinition } from "../venues/selector-native-definition.js";

const USER = "0x1111111111111111111111111111111111111111";
const ROUTER = "0x2222222222222222222222222222222222222222";
const POOL = "0x3333333333333333333333333333333333333333";
const VAULT = "0x4444444444444444444444444444444444444444";
const TOKEN_A = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const TOKEN_B = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const LP_TOKEN = "0x6c3f90f043a72fa612cbac8115ee7e52bde6e490";
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const RECEIVER = "0x5555555555555555555555555555555555555555";

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const WETH_WITHDRAWAL_TOPIC = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";

const padAddr = (a: string) => zeroPadValue(a, 32).toLowerCase();

function xferLog(idx: number, token: string, from: string, to: string, amount: bigint): ParityReceiptLog {
  return {
    idx,
    emitter: token.toLowerCase(),
    topics: [TRANSFER_TOPIC, padAddr(from), padAddr(to)],
    data: toBeHex(amount, 32).toLowerCase(),
  };
}

function nftXferLog(idx: number, nft: string, from: string, to: string, tokenId: bigint): ParityReceiptLog {
  return {
    idx,
    emitter: nft.toLowerCase(),
    topics: [TRANSFER_TOPIC, padAddr(from), padAddr(to), toBeHex(tokenId, 32).toLowerCase()],
    data: "0x",
  };
}

const TX_BASE = { txHash: "0x" + "ab".repeat(32), blockNumber: 26_500_000 };

test("classifyPhysicalNonConversion positively excludes true physical non-conversions", () => {
  // 1. 0x40c10f19 1-sided USDC mint (0 -> USER, 0 input) -> one-sided-outflow-only
  const mintFrame: ParityTraceFrame = {
    path: "",
    ok: true,
    kind: "call",
    sender: USER,
    target: TOKEN_A,
    input: "0x40c10f19" + "00".repeat(64),
    value: "0",
    output: "0x",
  };
  const mintTx: ParityTxSample = {
    ...TX_BASE,
    frames: [mintFrame],
    logs: [xferLog(0, TOKEN_A, ZeroAddress, USER, 500_000_000n)],
  };
  assert.equal(classifyPhysicalNonConversion(mintFrame, mintTx), "one-sided-outflow-only");

  // 2. Zero-movement state call -> zero-value-movement
  const stateFrame: ParityTraceFrame = {
    path: "",
    ok: true,
    kind: "call",
    sender: USER,
    target: POOL,
    input: "0xdeadbeef",
    value: "0",
    output: "0x",
  };
  assert.equal(classifyPhysicalNonConversion(stateFrame, { ...TX_BASE, frames: [stateFrame], logs: [] }), "zero-value-movement");

  // 3. UniV4 0x48c89491 LP deposit (+1.0 ETH, +1000 USDC into PoolManager, 0.05 ETH dust refund back, NFT minted, NO 0xf3cd914c swap)
  const lpAddTx: ParityTxSample = {
    ...TX_BASE,
    frames: [
      { path: "", ok: true, kind: "call", sender: USER, target: ROUTER, input: "0x11223344", value: String(10n ** 18n), output: "0x" },
      { path: "0", ok: true, kind: "call", sender: ROUTER, target: POOL, input: "0x48c89491", value: String(10n ** 18n), output: "0x" },
      { path: "0,0", ok: true, kind: "call", sender: POOL, target: ROUTER, input: "0xdead0001", value: "0", output: "0x" },
      { path: "0,0,0", ok: true, kind: "call", sender: ROUTER, target: TOKEN_A, input: "0x23b872dd", value: "0", output: "0x" },
      { path: "0,0,1", ok: true, kind: "call", sender: ROUTER, target: VAULT, input: "0x42842e0e", value: "0", output: "0x" },
      { path: "0,1", ok: true, kind: "call", sender: POOL, target: ROUTER, input: "0x", value: String(5n * 10n ** 16n), output: "0x" },
    ],
    logs: [
      xferLog(0, TOKEN_A, ROUTER, POOL, 1000_000_000n),
      nftXferLog(1, VAULT, ZeroAddress, USER, 777n), // 4-topic ERC-721 NFT ignored
    ],
  };
  assert.equal(classifyPhysicalNonConversion(lpAddTx.frames[1]!, lpAddTx), "one-sided-inflow-only");

  // 4. UniV4 0x48c89491 LP fee collect (-0.2 ETH, -500 USDC out of PoolManager, no 0xf3cd914c) -> one-sided-outflow-only
  const lpCollectTx: ParityTxSample = {
    ...TX_BASE,
    frames: [
      { path: "", ok: true, kind: "call", sender: USER, target: POOL, input: "0x48c89491", value: "0", output: "0x" },
      { path: "0", ok: true, kind: "call", sender: POOL, target: TOKEN_A, input: "0xa9059cbb", value: "0", output: "0x" },
      { path: "1", ok: true, kind: "call", sender: POOL, target: USER, input: "0x", value: String(2n * 10n ** 17n), output: "0x" },
    ],
    logs: [xferLog(0, TOKEN_A, POOL, USER, 500_000_000n)],
  };
  assert.equal(classifyPhysicalNonConversion(lpCollectTx.frames[0]!, lpCollectTx), "one-sided-outflow-only");

  // 5. Balanced 2-coin LP deposit (N-in-1-out: TOKEN_A + TOKEN_B in, LP_TOKEN minted out) -> multi-asset-non-1in1out
  const balancedLpAddTx: ParityTxSample = {
    ...TX_BASE,
    frames: [
      { path: "", ok: true, kind: "call", sender: USER, target: POOL, input: "0x0b4c7e4d", value: "0", output: "0x" },
      { path: "0", ok: true, kind: "call", sender: POOL, target: TOKEN_A, input: "0x23b872dd", value: "0", output: "0x" },
      { path: "1", ok: true, kind: "call", sender: POOL, target: TOKEN_B, input: "0x23b872dd", value: "0", output: "0x" },
      { path: "2", ok: true, kind: "call", sender: POOL, target: LP_TOKEN, input: "0x40c10f19", value: "0", output: "0x" },
    ],
    logs: [
      xferLog(0, TOKEN_A, USER, POOL, 1000_000_000n),
      xferLog(1, TOKEN_B, USER, POOL, 1000_000_000n),
      xferLog(2, LP_TOKEN, ZeroAddress, USER, 2000n * 10n ** 18n),
    ],
  };
  assert.equal(classifyPhysicalNonConversion(balancedLpAddTx.frames[0]!, balancedLpAddTx), "multi-asset-non-1in1out");

  // 6. Multi-token basket redemption (1-in-N-out: LP_TOKEN burned in, TOKEN_A + TOKEN_B paid out) -> multi-asset-non-1in1out
  const basketRedeemTx: ParityTxSample = {
    ...TX_BASE,
    frames: [
      { path: "", ok: true, kind: "call", sender: USER, target: POOL, input: "0xdb006a75", value: "0", output: "0x" },
      { path: "0", ok: true, kind: "call", sender: POOL, target: LP_TOKEN, input: "0x79cc6790", value: "0", output: "0x" },
      { path: "1", ok: true, kind: "call", sender: POOL, target: TOKEN_A, input: "0xa9059cbb", value: "0", output: "0x" },
      { path: "2", ok: true, kind: "call", sender: POOL, target: TOKEN_B, input: "0xa9059cbb", value: "0", output: "0x" },
    ],
    logs: [
      xferLog(0, LP_TOKEN, USER, ZeroAddress, 2000n * 10n ** 18n),
      xferLog(1, TOKEN_A, POOL, USER, 1000_000_000n),
      xferLog(2, TOKEN_B, POOL, USER, 1000_000_000n),
    ],
  };
  assert.equal(classifyPhysicalNonConversion(basketRedeemTx.frames[0]!, basketRedeemTx), "multi-asset-non-1in1out");
});

test("classifyPhysicalNonConversion hard-vetoes ALL real two-asset conversions (anti-cheat guarantee)", () => {
  // 5. Standard ERC20 <-> ERC20 swap (e.g. PancakeSwap V3 0x128acb08)
  const swapErc20Tx: ParityTxSample = {
    ...TX_BASE,
    frames: [
      { path: "", ok: true, kind: "call", sender: USER, target: POOL, input: "0x128acb08", value: "0", output: "0x" },
      { path: "0", ok: true, kind: "call", sender: POOL, target: TOKEN_B, input: "0xa9059cbb", value: "0", output: "0x" },
      { path: "1", ok: true, kind: "call", sender: POOL, target: USER, input: "0x19262d3c", value: "0", output: "0x" },
      { path: "1,0", ok: true, kind: "call", sender: USER, target: TOKEN_A, input: "0xa9059cbb", value: "0", output: "0x" },
    ],
    logs: [
      xferLog(0, TOKEN_B, POOL, USER, 2000_000_000n),
      xferLog(1, TOKEN_A, USER, POOL, 1999_500_000n),
    ],
  };
  assert.equal(classifyPhysicalNonConversion(swapErc20Tx.frames[0]!, swapErc20Tx), null);

  // 6. Native ETH <-> ERC20 swap (e.g. Mooniswap 0xe331d039)
  const swapEthTx: ParityTxSample = {
    ...TX_BASE,
    frames: [
      { path: "", ok: true, kind: "call", sender: USER, target: POOL, input: "0xe331d039", value: String(10n ** 18n), output: "0x" },
      { path: "0", ok: true, kind: "call", sender: POOL, target: TOKEN_A, input: "0xa9059cbb", value: "0", output: "0x" },
    ],
    logs: [xferLog(0, TOKEN_A, POOL, USER, 3000_000_000n)],
  };
  assert.equal(classifyPhysicalNonConversion(swapEthTx.frames[0]!, swapEthTx), null);

  // 7. Prepaid ERC20 -> Pool -> ERC20 out (UniV2 / DODO V2)
  const prepaidTx: ParityTxSample = {
    ...TX_BASE,
    frames: [
      { path: "", ok: true, kind: "call", sender: USER, target: ROUTER, input: "0xabcdef01", value: "0", output: "0x" },
      { path: "0", ok: true, kind: "call", sender: ROUTER, target: TOKEN_A, input: "0x23b872dd", value: "0", output: "0x" },
      { path: "1", ok: true, kind: "call", sender: ROUTER, target: POOL, input: "0x022c0d9f", value: "0", output: "0x" },
      { path: "1,0", ok: true, kind: "call", sender: POOL, target: TOKEN_B, input: "0xa9059cbb", value: "0", output: "0x" },
    ],
    logs: [
      xferLog(0, TOKEN_A, USER, POOL, 1000_000_000n),
      xferLog(1, TOKEN_B, POOL, ROUTER, 999_000_000n),
    ],
  };
  assert.equal(classifyPhysicalNonConversion(prepaidTx.frames[2]!, prepaidTx), null);

  // 8. Stateless Router (User -> Vault tokA, Vault -> User tokB; target=ROUTER doesn't touch funds)
  const statelessRouterTx: ParityTxSample = {
    ...TX_BASE,
    frames: [
      { path: "", ok: true, kind: "call", sender: USER, target: ROUTER, input: "0x750283bc", value: "0", output: "0x" },
      { path: "0", ok: true, kind: "call", sender: ROUTER, target: VAULT, input: "0xabcdef02", value: "0", output: "0x" },
      { path: "0,0", ok: true, kind: "call", sender: VAULT, target: TOKEN_A, input: "0x23b872dd", value: "0", output: "0x" },
      { path: "0,1", ok: true, kind: "call", sender: VAULT, target: TOKEN_B, input: "0xa9059cbb", value: "0", output: "0x" },
    ],
    logs: [
      xferLog(0, TOKEN_A, USER, VAULT, 100_000_000n),
      xferLog(1, TOKEN_B, VAULT, USER, 99_900_000n),
    ],
  };
  assert.equal(classifyPhysicalNonConversion(statelessRouterTx.frames[0]!, statelessRouterTx), null);

  // 9. External LP token burn (USER -> 0x0 LP_TOKEN) + stablecoin out (POOL -> USER TOKEN_A, e.g. Curve 3Pool 0x1a4d01d2)
  const curve3PoolRemoveTx: ParityTxSample = {
    ...TX_BASE,
    frames: [
      { path: "", ok: true, kind: "call", sender: USER, target: POOL, input: "0x1a4d01d2", value: "0", output: "0x" },
      { path: "0", ok: true, kind: "call", sender: POOL, target: LP_TOKEN, input: "0x79cc6790", value: "0", output: "0x" },
      { path: "1", ok: true, kind: "call", sender: POOL, target: TOKEN_A, input: "0xa9059cbb", value: "0", output: "0x" },
    ],
    logs: [
      xferLog(0, LP_TOKEN, USER, ZeroAddress, 100n * 10n ** 18n),
      xferLog(1, TOKEN_A, POOL, USER, 102_000_000n),
    ],
  };
  assert.equal(classifyPhysicalNonConversion(curve3PoolRemoveTx.frames[0]!, curve3PoolRemoveTx), null);

  // 10. ERC-4626 deposit with receiver !== sender
  const erc4626Tx: ParityTxSample = {
    ...TX_BASE,
    frames: [
      { path: "", ok: true, kind: "call", sender: USER, target: POOL, input: "0x6e553f65", value: "0", output: "0x" },
      { path: "0", ok: true, kind: "call", sender: POOL, target: TOKEN_A, input: "0x23b872dd", value: "0", output: "0x" },
    ],
    logs: [
      xferLog(0, TOKEN_A, USER, POOL, 1000_000_000n),
      xferLog(1, POOL, ZeroAddress, RECEIVER, 950_000_000n),
    ],
  };
  assert.equal(classifyPhysicalNonConversion(erc4626Tx.frames[0]!, erc4626Tx), null);

  // 11. WETH9 withdraw(uint256): Withdrawal(USER, wad) + ETH out
  const wethWithdrawTx: ParityTxSample = {
    ...TX_BASE,
    frames: [
      { path: "", ok: true, kind: "call", sender: USER, target: WETH, input: "0x2e1a7d4d", value: "0", output: "0x" },
      { path: "0", ok: true, kind: "call", sender: WETH, target: USER, input: "0x", value: String(10n ** 18n), output: "0x" },
    ],
    logs: [
      {
        idx: 0,
        emitter: WETH,
        topics: [WETH_WITHDRAWAL_TOPIC, padAddr(USER)],
        data: toBeHex(10n ** 18n, 32).toLowerCase(),
      },
    ],
  };
  assert.equal(classifyPhysicalNonConversion(wethWithdrawTx.frames[0]!, wethWithdrawTx), null);

  // 12. UniV4 unlock containing child 0xf3cd914c swap even if net asset delta is 0 -> vetoed by child swap selector
  const v4ZeroDeltaSwapTx: ParityTxSample = {
    ...TX_BASE,
    frames: [
      { path: "", ok: true, kind: "call", sender: USER, target: POOL, input: "0x48c89491", value: "0", output: "0x" },
      { path: "0", ok: true, kind: "call", sender: USER, target: POOL, input: "0xf3cd914c" + "00".repeat(32), value: "0", output: "0x" },
    ],
    logs: [],
  };
  assert.equal(classifyPhysicalNonConversion(v4ZeroDeltaSwapTx.frames[0]!, v4ZeroDeltaSwapTx), null);
});

test("analyze-selector-funnel and selector-discovery-parity-gate compute effective coverage with --tx-counts", () => {
  const curveDef = GENERATED_PRODUCTION_FAMILY_ENTRIES.find(
    e => e.module.selectorFamilyModule.definition.selector.toLowerCase() === "0x3df02124",
  )!.module.selectorFamilyModule.definition as unknown as SelectorNativeExecutionDefinition;

  const report = buildSelectorFunnelReport({
    exportDir: "/tmp/mock-export",
    continuationDir: null,
    definitions: new Map([["0x3df02124", curveDef]]),
    candidateEdges: [],
    txCoverageBySelector: new Map([
      [
        "0x3df02124",
        {
          selectorTxCount: 100,
          coveredTxCount: 60,
          fullyCoveredTxCount: 60,
          classifiedExcludedTxCount: 30,
          selectorCallCount: 120,
          preDedupDiscoveredCallCount: 80,
          classifiedExcludedCallCount: 30,
          uncoveredTargets: [{ target: POOL, count: 10 }],
        },
      ],
    ]),
  });

  const row = report.rows[0]!;
  // Effective denominator = 100 - 30 = 70 txs -> 60/70 = 85.71%; calls = 80/(120-30) = 88.89%
  assert.equal(row.classifiedExcludedTxCount, 30);
  assert.equal(row.txCoveragePct, 85.71);
  assert.equal(row.callCoveragePct, 88.89);
  assert.equal(row.preDedupParityOk, false);
  assert.equal(report.totals.classifiedExcludedTxCount, 30);
  assert.equal(report.totals.txCoveragePct, 85.71);

  const formatted = formatSelectorFunnelReport(report);
  assert.match(formatted, /60\+30ex\/100 \(86%\)!/);
  assert.match(formatted, /80\+30ex\/120 \(89%\)!/);

  const passRes = evaluatePreAggregatedSelectorParity({
    selector: "0x40c10f19",
    selectorTxCount: 100,
    coveredTxCount: 10,
    fullyCoveredTxCount: 10,
    classifiedExcludedTxCount: 90,
    selectorCallCount: 100,
    preDedupDiscoveredCallCount: 10,
    classifiedExcludedCallCount: 90,
  });
  assert.equal(passRes.parityOk, true);
  assert.equal(passRes.txCoveragePct, 100);
  assertPreDedupParityResult(passRes);

  const failRes = evaluatePreAggregatedSelectorParity({
    selector: "0x40c10f19",
    selectorTxCount: 100,
    coveredTxCount: 10,
    fullyCoveredTxCount: 10,
    classifiedExcludedTxCount: 80,
    selectorCallCount: 100,
    preDedupDiscoveredCallCount: 10,
    classifiedExcludedCallCount: 80,
    uncoveredTargets: [{ target: POOL, count: 10 }],
  });
  assert.equal(failRes.parityOk, false);
  assert.throws(() => assertPreDedupParityResult(failRes), /uncovered/);
});

test("sequential same-pool LP mint (0x0c3e4b54) + burn (0x1a4d01d2) pass discovery and physical 1-in-1-out verification", () => {
  const BOT = "0xe08d97e151473a848c3d9ca3f323cb720472d015";
  const FEI = "0x956f47f50a910163d8bf957cf5846d573e7f87ca";
  const THREE_CRV = "0x6c3f90f043a72fa612cbac8115ee7e52bde6e490";
  const METAPOOL = "0x06cb22615ba53e60d67bf6c341a0fd5e718e1655";
  const ADD_LIQ_TOPIC = "0x26f55a85081d24974e85c6c00045d0f0453991e95873f52bff0d21af4079a768";
  const REM_ONE_TOPIC = "0x5ad056f2e28a8cec232015406b843668c1e36cda598127ec3b8c59b8c72773a0";

  const addLiqIface = new Interface(["function add_liquidity(uint256[2] amounts, uint256 min_mint_amount, address receiver)"]);
  const remOneIface = new Interface(["function remove_liquidity_one_coin(uint256 burn_amount, int128 i, uint256 min_received)"]);
  const transferFromIface = new Interface(["function transferFrom(address,address,uint256)"]);
  const transferIface = new Interface(["function transfer(address,uint256)"]);

  const feiIn = 1_000_000_000_000_000_000_000n;
  const lpAmt = 980_000_000_000_000_000_000n;
  const crvOut = 975_000_000_000_000_000_000n;

  const frames: ParityTraceFrame[] = [
    { path: "", ok: true, kind: "call", sender: USER, target: BOT, input: "0x1d23a9c4", value: "0", output: "0x" },
    {
      path: "0",
      ok: true,
      kind: "call",
      sender: BOT,
      target: METAPOOL,
      input: addLiqIface.encodeFunctionData("add_liquidity", [[feiIn, 0n], lpAmt - 1n, BOT]).toLowerCase(),
      value: "0",
      output: toBeHex(lpAmt, 32).toLowerCase(),
    },
    {
      path: "0,0",
      ok: true,
      kind: "call",
      sender: METAPOOL,
      target: FEI,
      input: transferFromIface.encodeFunctionData("transferFrom", [BOT, METAPOOL, feiIn]).toLowerCase(),
      value: "0",
      output: toBeHex(1n, 32).toLowerCase(),
    },
    {
      path: "1",
      ok: true,
      kind: "call",
      sender: BOT,
      target: METAPOOL,
      input: remOneIface.encodeFunctionData("remove_liquidity_one_coin", [lpAmt, 1n, crvOut - 1n]).toLowerCase(),
      value: "0",
      output: toBeHex(crvOut, 32).toLowerCase(),
    },
    {
      path: "1,0",
      ok: true,
      kind: "call",
      sender: METAPOOL,
      target: THREE_CRV,
      input: transferIface.encodeFunctionData("transfer", [BOT, crvOut]).toLowerCase(),
      value: "0",
      output: toBeHex(1n, 32).toLowerCase(),
    },
  ];
  // Pool emits LP mint/burn directly without child CALLs, plus AddLiquidity/RemoveLiquidityOne events.
  const logs: ParityReceiptLog[] = [
    xferLog(0, FEI, BOT, METAPOOL, feiIn),
    xferLog(1, METAPOOL, ZeroAddress, BOT, lpAmt),
    { idx: 2, emitter: METAPOOL, topics: [ADD_LIQ_TOPIC, padAddr(BOT)], data: "0x" + "00".repeat(32 * 5) },
    xferLog(3, METAPOOL, BOT, ZeroAddress, lpAmt),
    xferLog(4, THREE_CRV, METAPOOL, BOT, crvOut),
    { idx: 5, emitter: METAPOOL, topics: [REM_ONE_TOPIC, padAddr(BOT)], data: "0x" + "00".repeat(32 * 4) },
  ];

  const ruleAdd = JSON.parse(readFileSync(new URL("../venues/selector-native/selector-0c3e4b54-family/edge-discovery.json", import.meta.url), "utf8"));
  const ruleRem = JSON.parse(readFileSync(new URL("../venues/selector-native/selector-1a4d01d2-family/edge-discovery.json", import.meta.url), "utf8"));
  const discovered = discoverFamilyEventEdges(frames, logs, { "0x0c3e4b54": ruleAdd, "0x1a4d01d2": ruleRem }, {});
  assert.equal(discovered.length, 2);

  const physCtx = createPhysicalTxContext(frames, logs);
  assert.equal(physCtx.multiOwnerLogs.length, 0);
  for (const edge of discovered) {
    assert.equal(verifyDiscoveredEdgePhysical1In1Out(edge, physCtx), null);
  }
  const kept = filterPhysicallyValidDiscoveredEdges(discovered, frames, logs);
  assert.equal(kept.length, 2);

  const addFlow = classifyPhysicalNonConversionFrameWithFlow(frames[1]!, physCtx);
  assert.deepEqual(addFlow, { reason: null, flow: { assetIn: FEI, assetOut: METAPOOL } });
  const remClassified = classifyPhysicalNonConversionFrameWithFlow(frames[3]!, physCtx);
  assert.equal(remClassified.reason, null);
});

test("disambiguateMultiOwnerClusters rejects stepSign===0 spectator absorption so WETH transfer inside 0x8201aa3f swap stays owned before WETH.withdraw siblings", () => {
  const amtIn = 1_096_809_473_295_968_039n;
  const wethOut = 4_653_947_333_846_415n;
  const wethOut1 = 4_631_548_290_811_855n;
  const wethOut2 = wethOut - wethOut1;
  const transferFromIface = new Interface(["function transferFrom(address,address,uint256)"]);
  const transferIface = new Interface(["function transfer(address,uint256)"]);
  const withdrawIface = new Interface(["function withdraw(uint256)"]);

  const frames: ParityTraceFrame[] = [
    { path: "", ok: true, kind: "call", sender: USER, target: ROUTER, input: "0x12345678", value: "0", output: "0x" },
    {
      path: "0",
      ok: true,
      kind: "call",
      sender: ROUTER,
      target: POOL,
      input: "0x8201aa3f" + "00".repeat(32),
      value: "0",
      output: "0x" + "00".repeat(32),
    },
    {
      path: "0,0",
      ok: true,
      kind: "call",
      sender: POOL,
      target: TOKEN_A,
      input: transferFromIface.encodeFunctionData("transferFrom", [ROUTER, POOL, amtIn]).toLowerCase(),
      value: "0",
      output: toBeHex(1n, 32).toLowerCase(),
    },
    {
      path: "0,1",
      ok: true,
      kind: "call",
      sender: POOL,
      target: WETH,
      input: transferIface.encodeFunctionData("transfer", [ROUTER, wethOut]).toLowerCase(),
      value: "0",
      output: toBeHex(1n, 32).toLowerCase(),
    },
    {
      path: "1",
      ok: true,
      kind: "call",
      sender: ROUTER,
      target: WETH,
      input: withdrawIface.encodeFunctionData("withdraw", [wethOut1]).toLowerCase(),
      value: "0",
      output: "0x",
    },
    {
      path: "1,0",
      ok: true,
      kind: "call",
      sender: WETH,
      target: ROUTER,
      input: "0x",
      value: String(wethOut1),
      output: "0x",
    },
    {
      path: "2",
      ok: true,
      kind: "call",
      sender: ROUTER,
      target: WETH,
      input: withdrawIface.encodeFunctionData("withdraw", [wethOut2]).toLowerCase(),
      value: "0",
      output: "0x",
    },
    {
      path: "2,0",
      ok: true,
      kind: "call",
      sender: WETH,
      target: ROUTER,
      input: "0x",
      value: String(wethOut2),
      output: "0x",
    },
  ];
  const logs: ParityReceiptLog[] = [
    xferLog(0, TOKEN_A, ROUTER, POOL, amtIn),
    xferLog(1, WETH, POOL, ROUTER, wethOut),
    { idx: 2, emitter: WETH, topics: [WETH_WITHDRAWAL_TOPIC, padAddr(ROUTER)], data: toBeHex(wethOut1, 32).toLowerCase() },
    { idx: 3, emitter: WETH, topics: [WETH_WITHDRAWAL_TOPIC, padAddr(ROUTER)], data: toBeHex(wethOut2, 32).toLowerCase() },
  ];

  const physCtx = createPhysicalTxContext(frames, logs);
  assert.equal(
    verifyDiscoveredEdgePhysical1In1Out(
      {
        selector: "0x8201aa3f",
        poolAddress: POOL,
        tokenIn: TOKEN_A,
        tokenOut: WETH,
        callPath: "0",
      },
      physCtx,
    ),
    null,
  );
});

test("wrapped-native conservation + monotonic log bounds disambiguate WETH.withdraw sibling before native-ETH swap that internally wraps WETH", () => {
  const WETH_DEPOSIT_TOPIC = "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c";
  const WETH_VAULT = "0x1b925f82fb47c99c2990d28ff26abd3c5e995fc0";
  const ethAmt = 16_825_698_795_735_043n;
  const usdcOut = 24_252_319n;
  const withdrawIface = new Interface(["function withdraw(uint256)"]);
  const transferIface = new Interface(["function transfer(address,uint256)"]);

  const frames: ParityTraceFrame[] = [
    { path: "", ok: true, kind: "call", sender: USER, target: ROUTER, input: "0x1d23a9c4", value: "0", output: "0x" },
    {
      path: "0",
      ok: true,
      kind: "call",
      sender: ROUTER,
      target: WETH,
      input: withdrawIface.encodeFunctionData("withdraw", [ethAmt]).toLowerCase(),
      value: "0",
      output: "0x",
    },
    {
      path: "0,0",
      ok: true,
      kind: "call",
      sender: WETH,
      target: ROUTER,
      input: "0x",
      value: String(ethAmt),
      output: "0x",
    },
    {
      path: "1",
      ok: true,
      kind: "call",
      sender: ROUTER,
      target: POOL,
      input: "0x2d59d767" + "00".repeat(128),
      value: String(ethAmt),
      output: "0x",
    },
    {
      path: "1,0",
      ok: true,
      kind: "call",
      sender: POOL,
      target: WETH,
      input: "0xd0e30db0",
      value: String(ethAmt),
      output: "0x",
    },
    {
      path: "1,1",
      ok: true,
      kind: "call",
      sender: POOL,
      target: WETH,
      input: transferIface.encodeFunctionData("transfer", [WETH_VAULT, ethAmt]).toLowerCase(),
      value: "0",
      output: toBeHex(1n, 32).toLowerCase(),
    },
    {
      path: "1,2",
      ok: true,
      kind: "call",
      sender: VAULT,
      target: TOKEN_A,
      input: transferIface.encodeFunctionData("transfer", [ROUTER, usdcOut]).toLowerCase(),
      value: "0",
      output: toBeHex(1n, 32).toLowerCase(),
    },
  ];
  const logs: ParityReceiptLog[] = [
    { idx: 0, emitter: WETH, topics: [WETH_WITHDRAWAL_TOPIC, padAddr(ROUTER)], data: toBeHex(ethAmt, 32).toLowerCase() },
    { idx: 1, emitter: WETH, topics: [WETH_DEPOSIT_TOPIC, padAddr(POOL)], data: toBeHex(ethAmt, 32).toLowerCase() },
    xferLog(2, WETH, POOL, WETH_VAULT, ethAmt),
    xferLog(3, TOKEN_A, VAULT, ROUTER, usdcOut),
  ];

  const physCtx = createPhysicalTxContext(frames, logs);
  assert.equal(
    verifyDiscoveredEdgePhysical1In1Out(
      {
        selector: "0x2d59d767",
        poolAddress: POOL,
        tokenIn: ZeroAddress,
        tokenOut: TOKEN_A,
        callPath: "1",
      },
      physCtx,
    ),
    null,
  );
  const flow = classifyPhysicalNonConversionFrameWithFlow(frames[3]!, physCtx);
  assert.equal(flow.reason, null);
});
