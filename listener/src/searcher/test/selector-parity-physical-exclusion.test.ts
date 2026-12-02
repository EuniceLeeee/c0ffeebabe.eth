import assert from "node:assert/strict";
import test from "node:test";
import { Interface, ZeroAddress, toBeHex, zeroPadValue } from "ethers";
import {
  classifyPhysicalNonConversion,
} from "../selector-parity-physical-exclusion.js";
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
